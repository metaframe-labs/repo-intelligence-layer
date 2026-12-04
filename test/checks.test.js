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
