const test = require('node:test');
const assert = require('node:assert/strict');
const { createProject } = require('./helpers');

// The TypeScript check shells out to the project's own compiler, so it is skipped here.
const env = { REPO_INTELLIGENCE_SKIP_CHECKS: 'tsc' };
const project = (t) => createProject(t, { 'src/app.ts': 'export const title = "Hello \u{1F600}";\n' });

test('blast check fails on a violation until that check is turned off', async (t) => {
  const repo = project(t);
  const before = await repo.cli(['blast', 'check', 'src/app.ts'], env);
  assert.equal(before.code, 1, before.output);
  assert.match(before.output, /Failed: Emoji Audit/);

  await repo.cli(['checks', 'disable', 'emoji']);
  const after = await repo.cli(['blast', 'check', 'src/app.ts'], env);
  assert.equal(after.code, 0, after.output);
  assert.match(after.output, /Emoji Audit.*off for this project/);
  assert.match(after.output, /all 4 enabled checks passed/);

  await repo.cli(['checks', 'enable', 'emoji']);
  assert.equal(repo.exists('repo-intelligence.config.json'), false);
});

test('model selection and checks share the config file without erasing each other', async (t) => {
  const repo = project(t);
  await repo.cli(['checks', 'disable', 'emoji', 'theme']);
  await repo.cli(['config', 'set', 'provider', 'anthropic']);
  assert.deepEqual(repo.json('repo-intelligence.config.json'), { checks: { emoji: false, theme: false }, provider: 'anthropic' });

  await repo.cli(['config', 'reset']);
  assert.deepEqual(repo.json('repo-intelligence.config.json'), { checks: { emoji: false, theme: false } });
});

test('unknown check names are rejected', async (t) => {
  const repo = project(t);
  const command = await repo.cli(['checks', 'disable', 'emoji', 'nope']);
  assert.equal(command.code, 1);
  assert.equal(repo.exists('repo-intelligence.config.json'), false, 'nothing is written');

  const run = await repo.cli(['blast', 'check', 'src/app.ts'], { REPO_INTELLIGENCE_SKIP_CHECKS: 'nope' });
  assert.equal(run.code, 1);
  assert.match(run.output, /Unknown check "nope"/);
});

const fakeCompiler = (body) => ({
  'tsconfig.json': '{}',
  'node_modules/typescript/bin/tsc': body,
  'src/app.ts': 'export const total = 1;\n',
});

test('the TypeScript check is skipped without a tsconfig.json', async (t) => {
  const repo = createProject(t, { 'src/app.js': 'module.exports = 1;\n' });
  const run = await repo.cli(['blast', 'check', 'src/app.js']);
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /TypeScript Compile.*no tsconfig\.json/);
  assert.match(run.output, /all 5 enabled checks passed/);
});

test('the TypeScript check says why it failed', async (t) => {
  const missing = createProject(t, { 'tsconfig.json': '{}' });
  const noCompiler = await missing.cli(['blast', 'tsc']);
  assert.equal(noCompiler.code, 1);
  assert.match(noCompiler.output, /TypeScript is not installed/);

  const errors = createProject(t, fakeCompiler("console.log('src/app.ts(1,1): error TS2322: Bad type.'); process.exit(2);"));
  const typeError = await errors.cli(['blast', 'tsc']);
  assert.equal(typeError.code, 1);
  assert.match(typeError.output, /1 TypeScript errors detected/);
  assert.match(typeError.output, /TS2322/);

  const broken = createProject(t, fakeCompiler("console.error('compiler exploded'); process.exit(1);"));
  const crash = await broken.cli(['blast', 'tsc']);
  assert.match(crash.output, /could not run[\s\S]*compiler exploded/);

  const clean = createProject(t, fakeCompiler(''));
  assert.equal((await clean.cli(['blast', 'tsc'])).code, 0);
});
