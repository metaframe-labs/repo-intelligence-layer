const test = require('node:test');
const assert = require('node:assert/strict');
const { createProject } = require('./helpers');

const page = 'export const Page = () => <div className="text-gray-900" />;\n';

test('Tailwind colors are reported only in packages that use theme variables', async (t) => {
  const project = createProject(t, {
    'package.json': '{}',
    'src/Home.tsx': page,
    'themed/package.json': '{}',
    'themed/src/index.css': ':root { --theme-accent: red; }',
    'themed/src/Home.tsx': page,
  });
  const audit = async (file) => (await project.cli(['theme', 'file', file])).output;

  assert.match(await audit('themed/src/Home.tsx'), /Hardcoded Tailwind Color/);
  // The nested package's variables say nothing about the root package.
  assert.match(await audit('src/Home.tsx'), /no theme violations/);

  project.write('src/tokens.ts', "export const accent = 'var(--theme-accent)';");
  assert.match(await audit('src/Home.tsx'), /Hardcoded Tailwind Color/);
});

test('an empty catch is an error only when nothing explains it', async (t) => {
  const project = createProject(t, {
    'src/silent.ts': 'try { run(); } catch {}\n',
    'src/explained.ts': 'try { run(); } catch { /* optional cleanup */ }\n',
  });
  const audit = async (file) => (await project.cli(['health', 'file', file])).output;

  assert.match(await audit('src/silent.ts'), /1 ERROR/);
  assert.match(await audit('src/explained.ts'), /0 ERROR.*1 WARNING/);
});

test('JSX in a .js file is parsed before it is audited', async (t) => {
  const project = createProject(t, {
    'src/View.js': 'export const View = () => <Text>{\'try {} catch {}\'}</Text>;\nexport const run = () => { try { go(); } catch {} };\n',
  });
  const output = (await project.cli(['health', 'file', 'src/View.js'])).output;
  assert.match(output, /1 ERROR/);
  assert.match(output, /line 2/);
});
