const test = require('node:test');
const assert = require('node:assert/strict');
const { createProject, startFakeOllama } = require('./helpers');

const source = (i) => `export function handler${i}() { return "long enough to be summarized ${i}"; }\n`;
const sources = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/m${i}.ts`, source(i)]));
const purposes = (project) => Object.values(project.nodes()).map((node) => node.semantic.purpose);
const summarized = (project) => purposes(project).filter(Boolean).length;

test('--no-llm indexes without calling a model, and a later run fills in summaries', async (t) => {
  const fake = await startFakeOllama(t);
  const project = createProject(t, { ...sources(3), 'src/short.ts': 'export * from "./m0";' });

  await project.cli(['watch', '--once', '--no-llm'], fake.env);
  assert.equal(fake.calls, 0);
  assert.equal(summarized(project), 0);

  await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.calls, 3, 'short files are not summarized');
  assert.equal(summarized(project), 3);

  await project.cli(['watch', '--once', '--no-llm'], fake.env);
  assert.equal(summarized(project), 3, 'unchanged files keep their summaries');
});

test('a failing provider is skipped after three requests and retried on the next run', async (t) => {
  const fake = await startFakeOllama(t);
  const project = createProject(t, sources(6));

  fake.mode = 'down';
  const run = await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.calls, 3);
  assert.equal(Object.keys(project.nodes()).length, 6, 'the structure is still indexed');
  assert.match(run.output, /6 file\(s\) are still waiting for a summary/);

  fake.mode = 'ok';
  await project.cli(['watch', '--once'], fake.env);
  assert.equal(summarized(project), 6);
});

test('unusable output is given up on after three attempts, until the model changes', async (t) => {
  const fake = await startFakeOllama(t);
  const project = createProject(t, sources(2));

  fake.mode = 'bad';
  for (let i = 0; i < 4; i++) await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.calls, 6);

  fake.mode = 'ok';
  await project.cli(['watch', '--once', '--model', 'another-model'], fake.env);
  assert.equal(summarized(project), 2);
});

test('an analyzer upgrade refreshes the structure and keeps summaries', async (t) => {
  const fake = await startFakeOllama(t);
  const project = createProject(t, sources(2));
  await project.cli(['watch', '--once'], fake.env);

  const state = project.json('ai-reports/.state.json');
  for (const entry of Object.values(state)) entry.analyzer = 0;
  project.write('ai-reports/.state.json', JSON.stringify(state));
  fake.calls = 0;

  await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.calls, 0);
  assert.equal(summarized(project), 2);
});

test('requests run in parallel up to the chosen limit', async (t) => {
  const fake = await startFakeOllama(t);
  const project = createProject(t, sources(9));
  fake.delay = 100;

  await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.peak, 1, 'a local provider works through one file at a time');

  project.remove('ai-reports');
  fake.peak = 0;
  await project.cli(['watch', '--once', '--concurrency', '3'], fake.env);
  assert.equal(fake.peak, 3);
  assert.equal(summarized(project), 9);
  assert.equal(Object.keys(project.json('ai-reports/.state.json')).length, 9);
});

test('a failing provider is still cut off when requests run in parallel', async (t) => {
  const fake = await startFakeOllama(t);
  const project = createProject(t, sources(20));
  fake.mode = 'down';

  await project.cli(['watch', '--once', '--concurrency', '4'], fake.env);
  assert.ok(fake.calls <= 6, 'at most the limit plus the requests already in flight, got ' + fake.calls);
  assert.equal(Object.keys(project.nodes()).length, 20);
});

test('rate-limited requests are retried', async (t) => {
  const fake = await startFakeOllama(t);
  const project = createProject(t, sources(1));
  fake.rateLimits = 2;

  await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.calls, 3);
  assert.equal(summarized(project), 1);
});

test('concurrency defaults by provider and rejects invalid values', async (t) => {
  const { resolveConcurrency } = require('../lib/llm');
  delete process.env.REPO_INTELLIGENCE_CONCURRENCY;
  assert.equal(resolveConcurrency({ provider: 'anthropic' }), 4);
  assert.equal(resolveConcurrency({ provider: 'lmstudio' }), 1);

  const run = await createProject(t, sources(1)).cli(['watch', '--once', '--concurrency', '0']);
  assert.equal(run.code, 1);
  assert.match(run.output, /Concurrency must be/);
});

test('--reindex regenerates summaries, keeping the old ones until new ones arrive', async (t) => {
  const fake = await startFakeOllama(t);
  const project = createProject(t, { ...sources(4), 'src/short.ts': 'export * from "./m0";' });
  await project.cli(['watch', '--once'], fake.env);

  fake.calls = 0;
  await project.cli(['watch', '--once', '--reindex', '--no-llm'], fake.env);
  await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.calls, 0, 'a structure-only reindex does not queue summaries');

  fake.mode = 'down';
  await project.cli(['watch', '--once', '--reindex'], fake.env);
  assert.equal(summarized(project), 4, 'a failed run erases nothing');

  fake.mode = 'ok';
  fake.calls = 0;
  await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.calls, 4, 'the next run resumes; the short file needs no summary');

  fake.calls = 0;
  await project.cli(['watch', '--once'], fake.env);
  assert.equal(fake.calls, 0);
});
