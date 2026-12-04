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
  assert.match(run.output, /6 file\(s\) still lack a summary/);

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
