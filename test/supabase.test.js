const test = require('node:test');
const assert = require('node:assert/strict');
const { createProject } = require('./helpers');

const tables = async (project) => {
  const run = await project.cli(['supabase', 'map']);
  assert.equal(run.code, 0, run.output);
  return Object.keys(project.json('ai-reports/supabase_map.json').tables).sort();
};

test('the Supabase map follows changes to code and migrations', async (t) => {
  const project = createProject(t, { 'services/notes.ts': "export const load = () => supabase.from('notes').select('*');" });
  assert.deepEqual(await tables(project), ['notes']);

  project.write('services/tags.ts', "export const load = () => supabase.from('tags').select('*');");
  project.write('supabase/migrations/1_init.sql', 'create table profiles (id uuid primary key);');
  assert.deepEqual(await tables(project), ['notes', 'profiles', 'tags']);

  project.remove('services/notes.ts');
  assert.deepEqual(await tables(project), ['profiles', 'tags']);
});

test('asking for help does not scan or write anything', async (t) => {
  const project = createProject(t, { 'services/notes.ts': "supabase.from('notes');" });
  assert.equal((await project.cli(['supabase', 'help'])).code, 0);
  assert.equal(project.exists('ai-reports'), false);
});
