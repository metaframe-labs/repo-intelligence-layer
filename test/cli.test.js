const test = require('node:test');
const assert = require('node:assert/strict');
const { createProject } = require('./helpers');
const { TOOLS } = require('../lib/tools');

test('every tool runs and its help names the published command', async (t) => {
  const project = createProject(t, { 'src/app.ts': 'export const app = 1;' });
  for (const { alias } of TOOLS) {
    const run = await project.cli([alias, 'help']);
    assert.equal(run.code, 0, `${alias}: ${run.output}`);
    assert.doesNotMatch(run.output, /\.agents\/|node scripts\/|depencies/, alias);
  }
});

test('Git errors do not leak into output outside a repository', async (t) => {
  const project = createProject(t, { 'src/app.ts': 'export const app = 1;' });
  await project.cli(['watch', '--once', '--no-llm']);
  // GIT_CEILING_DIRECTORIES keeps Git from finding a repository above the temp directory.
  const env = { GIT_CEILING_DIRECTORIES: require('path').dirname(project.root) };
  for (const args of [['kg', 'file', 'src/app.ts'], ['blast', 'changed']]) {
    const run = await project.cli(args, env);
    assert.doesNotMatch(run.output, /fatal:|not a git repository/i, args.join(' '));
  }
});

test('the package follows its own zero-emoji rule', () => {
  const fs = require('fs');
  const path = require('path');
  const emoji = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}✓✔✖✗]/u;
  const root = path.join(__dirname, '..');
  const files = ['mcp-server.js', 'README.md', ...['bin', 'lib', 'scripts'].flatMap((dir) =>
    fs.readdirSync(path.join(root, dir)).map((name) => dir + '/' + name))];

  const offenders = files.flatMap((file) => fs.readFileSync(path.join(root, file), 'utf8').split('\n')
    .map((line, i) => (emoji.test(line) ? file + ':' + (i + 1) : null))
    .filter(Boolean));
  assert.deepEqual(offenders, []);
});

test('the package passes its own code health errors', () => {
  const fs = require('fs');
  const path = require('path');
  const { auditCodeHealth } = require('../scripts/code-health');
  const root = path.join(__dirname, '..');
  const files = ['mcp-server.js', ...['bin', 'lib', 'scripts'].flatMap((dir) =>
    fs.readdirSync(path.join(root, dir)).map((name) => dir + '/' + name))];

  const errors = files.flatMap((file) => auditCodeHealth(path.join(root, file))
    .filter((issue) => issue.severity === 'ERROR')
    .map((issue) => file + ':' + issue.line + ' ' + issue.rule));
  assert.deepEqual(errors, []);
});

test('blast full reports a totals line for each audit', async (t) => {
  const project = createProject(t, { 'src/app.ts': 'export const title = "Hello \u{1F600}";\nexport const color = "#ff0000";\n' });
  const run = await project.cli(['blast', 'full']);
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /\[THEME\][^\n]*\n[^\n]*\n\s+TOTAL/);
  assert.match(run.output, /\[EMOJI\][^\n]*\n[^\n]*\n\s+TOTAL/);
});
