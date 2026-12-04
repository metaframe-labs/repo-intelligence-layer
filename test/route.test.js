const test = require('node:test');
const assert = require('node:assert/strict');
const { createProject } = require('./helpers');

const screen = 'export default function Screen() { return null; }';
const routes = async (project) => {
  const run = await project.cli(['route', 'map']);
  assert.equal(run.code, 0, run.output);
  return project.json('ai-reports/route_map.json');
};
const callers = (map, file) => map.screens.find((s) => s.file === file).callers.map((c) => c.callerFile + ':' + c.line).sort();

test('every form of navigation call is matched, including route groups', async (t) => {
  const project = createProject(t, {
    'app/(auth)/login.tsx': screen,
    'app/(tabs)/settings.tsx': screen,
    'app/(modal)/settings.tsx': screen,
    'app/note/[id].tsx': screen,
    'app/note/new.tsx': screen,
    'components/Nav.tsx': [
      "router.replace('/(auth)/login');",
      "router.push('/login?from=a' as any);",
      "router.push({ pathname: '/(auth)/login', params: {} });",
      'router.navigate(',
      "  ok ? '/(modal)/settings' : '/note/new',",
      ');',
      'router.push(`/note/${id}`);',
      "export const a = <Redirect href=\"/(auth)/login\" />;",
      "export const b = <Link href={'/settings'}>x</Link>;",
      "// router.push('/login') in a comment",
    ].join('\n'),
  });
  const map = await routes(project);

  assert.deepEqual(callers(map, 'app/(auth)/login.tsx'), ['components/Nav.tsx:1', 'components/Nav.tsx:2', 'components/Nav.tsx:3', 'components/Nav.tsx:8']);
  assert.deepEqual(callers(map, 'app/(modal)/settings.tsx'), ['components/Nav.tsx:4', 'components/Nav.tsx:9']);
  assert.deepEqual(callers(map, 'app/(tabs)/settings.tsx'), ['components/Nav.tsx:9'], 'a named group selects one screen');
  assert.deepEqual(callers(map, 'app/note/new.tsx'), ['components/Nav.tsx:4'], 'a static screen wins over a dynamic one');
  assert.deepEqual(callers(map, 'app/note/[id].tsx'), ['components/Nav.tsx:7']);
  assert.equal(map.unmatchedCalls.length, 0);
});

test('calls stay within their own app', async (t) => {
  const project = createProject(t, {
    'app/about.tsx': screen,
    'lite/package.json': '{}',
    'lite/app/about.tsx': screen,
    'lite/app/home.tsx': "export default () => <Link href=\"/about\">x</Link>;",
    'website/package.json': '{"dependencies":{"react-router-dom":"1"}}',
    'website/src/Nav.tsx': "export default () => <Link href=\"/about\">x</Link>;",
    'components/Nav.tsx': "router.push('/about');",
  });
  const map = await routes(project);

  assert.deepEqual(callers(map, 'app/about.tsx'), ['components/Nav.tsx:1']);
  assert.deepEqual(callers(map, 'lite/app/about.tsx'), ['lite/app/home.tsx:1']);

  const report = await project.cli(['route', 'callers', 'about']);
  assert.match(report.output, /in root/);
  assert.match(report.output, /in lite/);
});

test('a new caller outside app/ shows up on the next query', async (t) => {
  const project = createProject(t, { 'app/about.tsx': screen });
  await routes(project);
  project.write('components/Late.tsx', "router.push('/about');");
  assert.deepEqual(callers(await routes(project), 'app/about.tsx'), ['components/Late.tsx:1']);
});

test('route values outside navigation calls are listed as possible references', async (t) => {
  const project = createProject(t, {
    'app/(modal)/archive.tsx': screen,
    'app/tasks.tsx': screen,
    'components/Menu.tsx': [
      "const items = [{ route: '/(modal)/archive' }, { path: '/tasks' }];",
      "const here = pathname === '/(modal)/archive';",
      "fetch('/tasks'); const api = { url: '/tasks' };",
      "router.push('/tasks');",
      "export const a = <Row route={on ? '/tasks' : null} />;",
      "const gone = { route: '/missing' };",
    ].join('\n'),
  });
  const map = await routes(project);
  const refs = (file) => map.screens.find((s) => s.file === file).references.map((r) => r.line);

  assert.deepEqual(refs('app/(modal)/archive.tsx'), [1, 2]);
  assert.deepEqual(refs('app/tasks.tsx'), [1, 5]);
  assert.deepEqual(callers(map, 'app/tasks.tsx'), ['components/Menu.tsx:4']);
  assert.equal(map.unmatchedCalls.length, 0);

  const report = await project.cli(['route', 'callers', 'archive']);
  assert.match(report.output, /No navigate call found/);
  assert.match(report.output, /Possible references.*: 2/);
});
