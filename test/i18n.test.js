const test = require('node:test');
const assert = require('node:assert/strict');
const { createProject } = require('./helpers');

test('translation usage follows deleted, renamed, and changed files', async (t) => {
  const project = createProject(t, {
    'translations/en.json': '{"hello":"Hello there"}',
    'src/a.ts': 't("hello");',
    'src/b.ts': 't("hello");',
  });
  const query = async () => {
    const run = await project.cli(['i18n', 'query', 'Hello there']);
    assert.equal(run.code, 0, run.output);
    return run.output;
  };
  assert.match(await query(), /Used in files \(2\)/);

  project.remove('src/b.ts');
  assert.doesNotMatch(await query(), /src\/b\.ts/);

  require('fs').renameSync(project.path('src/a.ts'), project.path('src/renamed.ts'));
  const renamed = await query();
  assert.match(renamed, /src\/renamed\.ts:1/);
  assert.doesNotMatch(renamed, /src\/a\.ts/);

  project.write('translations/en.json', '{"hello":"Welcome"}');
  assert.match(await query(), /No matching i18n key/);
});
