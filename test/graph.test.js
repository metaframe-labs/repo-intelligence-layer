const test = require('node:test');
const assert = require('node:assert/strict');
const { createProject } = require('./helpers');
const { findModuleReferences } = require('../lib/imports');

const index = async (project) => {
  const run = await project.cli(['watch', '--once', '--no-llm']);
  assert.equal(run.code, 0, run.output);
  return run;
};
const importers = (project, file) => [...project.nodes()[file].importedBy].sort();

test('module references are read from the AST, not from comments or strings', () => {
  const source = [
    'import a from "./a";',
    'export * from "./b";',
    'const c = require("./c");',
    'const d = () => import("./d");',
    'type E = import("./e").E;',
    'import f = require("./f");',
    '// import x from "./comment";',
    'const text = "import y from \'./string\'";',
    'const g = (name: string) => import(name);',
  ].join('\n');

  const references = findModuleReferences('sample.ts', source);
  assert.deepEqual(references.map((r) => r.spec), ['./a', './b', './c', './d', './e', './f']);
  assert.deepEqual(references.map((r) => r.line), [1, 2, 3, 4, 5, 6]);
});

test('dependencies resolve through barrels, aliases, and ".js" specifiers', async (t) => {
  const project = createProject(t, {
    'tsconfig.json': '{\n  // comments are allowed\n  "compilerOptions": { "paths": { "@/*": ["./src/*"] } },\n}',
    'src/core.ts': 'export const core = 1;',
    'src/barrel.ts': 'export * from "./core";',
    'src/alias.ts': 'import { core } from "@/core";\nexport const alias = core;',
    'src/esm.ts': 'import { core } from "./core.js";\nexport const esm = core;',
    'src/ui/index.ts': 'import { core } from "../barrel";\nexport const ui = core;',
    'src/app.ts': 'import { ui } from "./ui";\nexport const app = ui;',
  });
  await index(project);

  assert.deepEqual(importers(project, 'src/core.ts'), ['src/alias.ts', 'src/barrel.ts', 'src/esm.ts']);
  assert.deepEqual(importers(project, 'src/ui/index.ts'), ['src/app.ts']);

  const dependents = await project.cli(['kg', 'dependents', 'src/ui/index.ts']);
  assert.match(dependents.output, /src\/app\.ts:1/);
});

test('blast impact reports direct and indirect dependents, and unknown files', async (t) => {
  const project = createProject(t, {
    'src/core.ts': 'export const core = 1;',
    'src/middle.ts': 'import { core } from "./core";\nexport const middle = core;',
    'src/top.ts': 'import { middle } from "./middle";\nexport const top = middle;',
  });
  await index(project);

  const impact = await project.cli(['blast', 'impact', 'src/core.ts']);
  assert.match(impact.output, /1 direct dependents.*\(1 indirect\)/);
  assert.match(impact.output, /src\/middle\.ts/);

  assert.match((await project.cli(['blast', 'impact', 'src/top.ts'])).output, /No dependents/);
  assert.match((await project.cli(['blast', 'impact', 'src/missing.ts'])).output, /impact is unknown/);
});

test('moved, deleted, and emptied files leave the graph', async (t) => {
  const project = createProject(t, {
    'src/util.ts': 'export const util = 1;',
    'src/app.ts': 'import { util } from "./util";\nimport { later } from "./later";\nexport const app = util + later;',
    'ai-reports/i18n_index.json': '{"keep":true}',
  });
  await index(project);

  project.write('src/later.ts', 'export const later = 2;');
  await index(project);
  assert.deepEqual(importers(project, 'src/later.ts'), ['src/app.ts'], 'a target created later is linked');

  project.remove('src/util.ts');
  project.write('src/util/index.ts', 'export const util = 1;');
  await index(project);
  assert.equal(project.nodes()['src/util.ts'], undefined);
  assert.deepEqual(importers(project, 'src/util/index.ts'), ['src/app.ts'], 'an unchanged importer follows the move');

  // Sidecars are cleaned up even when the state file was deleted.
  project.remove('ai-reports/.state.json');
  project.remove('src/util');
  project.write('src/later.ts', '');
  await index(project);
  assert.deepEqual(Object.keys(project.nodes()), ['src/app.ts']);
  assert.equal(project.exists('ai-reports/src/util'), false);
  assert.equal(project.exists('ai-reports/i18n_index.json'), true, 'other reports are left alone');
});

test('JavaScript files are part of the graph, without bundles or tool configuration', async (t) => {
  const project = createProject(t, {
    'src/app.tsx': 'import Logo from "./Logo";\nimport { run } from "./run";\nimport { both } from "./both.js";\nimport { dir } from "./dir";',
    'src/Logo.js': 'export default () => <Image source={require("./icon")} />;',
    'src/icon.jsx': 'export default 1;',
    'src/run.js': 'const x = require("./both");\nmodule.exports = { run: x };',
    'src/both.ts': 'export const both = 1;',
    'src/both.js': 'export const both = 1;',
    'src/dir/index.js': 'export const dir = 1;',
    'config.cjs': 'module.exports = {};',
    '.eslintrc.js': 'module.exports = {};',
    '.tool/run.js': 'module.exports = {};',
    'public/lib.min.js': 'var a=1;',
    'public/bundle.js': 'var a=1;'.repeat(10000),
  });
  await index(project);

  const nodes = project.nodes();
  assert.deepEqual(Object.keys(nodes).sort(), ['config.cjs', 'src/Logo.js', 'src/app.tsx', 'src/both.js', 'src/both.ts', 'src/dir/index.js', 'src/icon.jsx', 'src/run.js']);
  assert.deepEqual(importers(project, 'src/Logo.js'), ['src/app.tsx']);
  assert.deepEqual(importers(project, 'src/icon.jsx'), ['src/Logo.js'], 'JSX in a .js file is parsed');
  assert.deepEqual(importers(project, 'src/dir/index.js'), ['src/app.tsx']);
  assert.deepEqual(importers(project, 'src/both.ts'), ['src/app.tsx', 'src/run.js'], 'TypeScript wins over a JavaScript twin');
  assert.equal(project.json('ai-reports/src/Logo.js.json').objective.language, 'JavaScript');
});

test('search results stay short while the file view lists every name', async (t) => {
  const names = Array.from({ length: 25 }, (_, i) => 'helper' + i);
  const project = createProject(t, {
    'src/many.ts': names.concat('needleHere').map((name) => 'export function ' + name + '() {}').join('\n'),
  });
  await index(project);

  const query = (await project.cli(['kg', 'query', 'needle'])).output;
  assert.match(query, /^needleHere, helper0, .*helper8, \+16 more\r?$/m);
  assert.doesNotMatch(query, /helper9\b/);

  const file = (await project.cli(['kg', 'file', 'src/many.ts'])).output;
  assert.match(file, /Entities\s+26 \(listed below\)/);
  for (const name of names) assert.match(file, new RegExp('\\b' + name + '\\b'));
});

test('impact never counts a file as affected by itself', async (t) => {
  const project = createProject(t, {
    'src/a.ts': 'import { b } from "./b";\nexport const a = 1;',
    'src/b.ts': 'import { a } from "./a";\nexport const b = 2;',
  });
  await index(project);
  assert.match((await project.cli(['kg', 'impact', 'src/a.ts'])).output, /1 file\(s\) affected/);
});

test('the freshness warning follows content, not modification times', async (t) => {
  const fs = require('fs');
  const project = createProject(t, { 'src/a.ts': 'export const a = 1;', 'src/b.ts': 'export const b = 2;', 'src/empty.ts': '' });
  await index(project);
  const query = async () => (await project.cli(['kg', 'file', 'src/a.ts'])).output;

  const later = new Date(Date.now() + 60000);
  fs.utimesSync(project.path('src/a.ts'), later, later);
  assert.doesNotMatch(await query(), /differ from the graph/);

  project.write('src/a.ts', 'export const a = 3;');
  project.write('src/new.ts', 'export const c = 1;');
  project.remove('src/b.ts');
  assert.match(await query(), /3 file\(s\) differ from the graph/);

  await index(project);
  assert.doesNotMatch(await query(), /differ from the graph/);
});
