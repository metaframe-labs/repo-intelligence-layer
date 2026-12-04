// lib/watcher.js — headless knowledge-graph indexer.
//
// Scans the target repo's TypeScript sources, writes one JSON sidecar per file
// under ai-reports/, and merges them into ai-reports/knowledge_graph.json.
// Structural facts come from the TypeScript AST; the selected LLM provider only
// supplies a one-line "purpose" per file and can be switched off entirely.
// Progress is logged to stderr.

const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { execFileSync } = require('child_process');
const ts = require('typescript');
const { discoverAppRoots } = require('./detect');
const { resolveLlmConfig, validateConfig, generateText, parseJsonResponse } = require('./llm');

const POLL_INTERVAL_MS = 5000;
const IGNORED_DIRS = new Set([
  'node_modules', '.next', '.git', 'ai-reports', '.expo', 'coverage', 'android', 'ios', 'dist', 'build', '.agents',
]);

const PURPOSE_SCHEMA = {
  type: 'object',
  properties: { purpose: { type: 'string', maxLength: 90 } },
  required: ['purpose'],
};

const log = (message) => console.error(`[repo-intel] ${message}`);
const hashContent = (content) => createHash('md5').update(content).digest('hex');

function getCodeFiles(dir, fileList = []) {
  for (const entry of fs.readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const filePath = path.join(dir, entry);
    if (fs.statSync(filePath).isDirectory()) getCodeFiles(filePath, fileList);
    else if (/\.tsx?$/.test(filePath)) fileList.push(filePath);
  }
  return fileList;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// Expo Router's file-based convention, derived from the path alone.
function computeRoute(rel, appDirPrefixes) {
  const none = { isRoute: false, isLayout: false, isDynamic: false, route: null };
  const prefix = appDirPrefixes.find((p) => rel.startsWith(p));
  if (!prefix) return none;

  let segment = rel.slice(prefix.length).replace(/\.tsx?$/, '');
  const baseName = segment.split('/').pop() || '';
  if (baseName.startsWith('_layout')) return { ...none, isLayout: true };
  if (baseName.startsWith('+')) return none; // +not-found, etc.
  if (baseName === 'index') segment = segment.slice(0, -'index'.length).replace(/\/$/, '');

  return { isRoute: true, isLayout: false, isDynamic: /\[.+\]/.test(segment), route: '/' + segment };
}

function baseFacts(filePath, content) {
  return {
    language: filePath.endsWith('.tsx') ? 'TypeScript (TSX)' : 'TypeScript',
    lines: content.split('\n').length,
    jsx: false, imports: 0, exports: 0, functions: 0, hooks: 0, components: 0,
  };
}

function analyzeWithAst(filePath, content) {
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);
  const objective = baseFacts(filePath, content);
  const entities = [];
  const calls = new Set();
  const renders = new Set(); // components rendered in JSX (usage, not import)

  const hasModifier = (node, syntaxKind) =>
    ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === syntaxKind);
  const isExported = (node) => hasModifier(node, ts.SyntaxKind.ExportKeyword);
  const isAsync = (node) => hasModifier(node, ts.SyntaxKind.AsyncKeyword);

  function addEntity(name, async, exported) {
    const type = /^[A-Z]/.test(name) ? 'component' : /^use[A-Z0-9]/.test(name) ? 'hook' : 'function';
    if (exported) objective.exports++;
    entities.push({ name, type, async, exported });
  }

  function visit(node) {
    if (ts.isImportDeclaration(node)) objective.imports++;
    if (ts.isExportAssignment(node)) objective.exports++;
    if (ts.isExportDeclaration(node)) {
      objective.exports += node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements.length : 1;
    }
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) objective.jsx = true;
    if (ts.isJsxElement(node)) renders.add(node.openingElement.tagName.getText(sourceFile));
    if (ts.isJsxSelfClosingElement(node)) renders.add(node.tagName.getText(sourceFile));

    if (ts.isFunctionDeclaration(node) && node.name) addEntity(node.name.text, isAsync(node), isExported(node));

    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        const init = decl.initializer;
        if (ts.isIdentifier(decl.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          addEntity(decl.name.text, isAsync(init), isExported(node));
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) calls.add(expr.text);
      else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) calls.add(expr.name.text);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  for (const type of ['function', 'hook', 'component']) {
    objective[`${type}s`] = entities.filter((e) => e.type === type).length;
  }

  return { objective, entities, calls: [...calls].slice(0, 50), renders: [...renders].slice(0, 50) };
}

function safeAnalyzeWithAst(filePath, content) {
  try {
    return analyzeWithAst(filePath, content);
  } catch (err) {
    log(`AST analysis failed for ${filePath}: ${err.message}`);
    return { objective: baseFacts(filePath, content), entities: [], calls: [], renders: [] };
  }
}

// The model receives the facts the parser extracted, never the raw source. It
// summarizes given facts, which keeps the hallucination surface small. The prompt
// deliberately offers no canned fallback sentence: small models apply it to every file.
function buildPurposePrompt(rel, facts, dependencies) {
  return `Describe the purpose of one source file in a code repository.

File: ${rel}
Declared names: ${facts.entities.map((e) => e.name).slice(0, 20).join(', ') || 'none'}
Imports: ${dependencies.slice(0, 15).join(', ') || 'none'}

Rules:
- Write ONE English sentence of at most 12 words.
- Say what the file does, inferred from its path, declared names, and imports.
- Start with a verb, such as "Renders", "Provides", "Manages", or "Defines".
- Do not just list the names or imports back.
- Do not claim behavior that nothing above suggests.

Fill in the purpose field.`;
}

async function describePurpose(llmConfig, rel, facts, dependencies) {
  const prompt = buildPurposePrompt(rel, facts, dependencies);

  try {
    const parsed = parseJsonResponse(await generateText(llmConfig, { prompt, schema: PURPOSE_SCHEMA }));
    return typeof parsed.purpose === 'string' ? parsed.purpose : null;
  } catch (err) {
    log(`LLM request failed for ${rel}: ${err.message}`);
    return null;
  }
}

function extractDependencies(content) {
  const deps = new Set();
  for (const regex of [/import\s+(?:[\w*\s{},]+from\s+)?["']([^"']+)["']/g, /require\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of content.matchAll(regex)) deps.add(match[1]);
  }
  return [...deps];
}

// Path aliases (e.g. "@/*") are read from the target project's own tsconfig.json.
function loadPathAliases(root) {
  const tsconfigPath = path.join(root, 'tsconfig.json');
  if (!fs.existsSync(tsconfigPath)) return [];
  // TypeScript's own reader tolerates comments and trailing commas.
  const { config } = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  const baseUrl = config?.compilerOptions?.baseUrl || '.';
  return Object.entries(config?.compilerOptions?.paths || {})
    .filter(([key, values]) => key.endsWith('/*') && Array.isArray(values))
    .map(([key, values]) => ({
      prefix: key.slice(0, -1),
      targets: values.filter((v) => v.endsWith('/*')).map((v) => path.join(root, baseUrl, v.slice(0, -1))),
    }))
    .filter((alias) => alias.targets.length);
}

function createProject(root) {
  const reportsDir = path.join(root, 'ai-reports');
  const statePath = path.join(reportsDir, '.state.json');
  const relPath = (file) => path.relative(root, file).replace(/\\/g, '/');
  const appDirPrefixes = discoverAppRoots(root).map((r) => relPath(r.dir) + '/');
  const aliases = loadPathAliases(root);

  let gitCommit = 'unknown';
  try {
    gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    // not a git repository, or no commit yet
  }

  function resolveImport(fromFile, spec) {
    let bases;
    if (spec.startsWith('.')) {
      bases = [path.join(path.dirname(fromFile), spec)];
    } else {
      const alias = aliases.find((a) => spec.startsWith(a.prefix));
      if (!alias) return null; // external package
      bases = alias.targets.map((t) => path.join(t, spec.slice(alias.prefix.length)));
    }
    for (const base of bases) {
      const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')];
      const found = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
      if (found) return relPath(found);
    }
    return null;
  }

  function getSidecars(dir, fileList = []) {
    for (const entry of fs.readdirSync(dir)) {
      if (entry === 'knowledge_graph.json' || entry.startsWith('.')) continue;
      const filePath = path.join(dir, entry);
      if (fs.statSync(filePath).isDirectory()) getSidecars(filePath, fileList);
      else if (filePath.endsWith('.json')) fileList.push(filePath);
    }
    return fileList;
  }

  function rebuildKnowledgeGraph() {
    const nodes = {};
    for (const file of getSidecars(reportsDir)) {
      const data = readJson(file, null);
      if (data && typeof data.file === 'string') nodes[data.file] = { ...data, importedBy: [] };
    }
    for (const node of Object.values(nodes)) {
      for (const dep of node.graph?.dependencies || []) nodes[dep]?.importedBy.push(node.file);
    }
    for (const node of Object.values(nodes)) node.importance = node.importedBy.length;
    writeJson(path.join(reportsDir, 'knowledge_graph.json'), { generatedAt: Date.now(), nodes });
  }

  async function analyzeFile(file, content, llmConfig) {
    const rel = relPath(file);
    // Very short files are only recorded in the state, so they are not retried every cycle.
    if (content.trim().length < 50) return;

    const dependencies = extractDependencies(content).map((spec) => resolveImport(file, spec) ?? spec);
    const facts = safeAnalyzeWithAst(file, content);
    const framework = dependencies.some((d) => d.startsWith('react-native'))
      ? 'React Native'
      : dependencies.some((d) => d === 'react' || d.startsWith('react/')) ? 'React' : 'TypeScript';
    const purpose = llmConfig ? await describePurpose(llmConfig, rel, facts, dependencies) : null;

    writeJson(path.join(reportsDir, `${rel}.json`), {
      file: rel,
      objective: { ...facts.objective, framework, ...computeRoute(rel, appDirPrefixes) },
      semantic: { purpose },
      graph: { dependencies, calls: facts.calls, renders: facts.renders },
      entities: facts.entities,
      identity: { analysisId: randomUUID(), fileHash: hashContent(content), gitCommit },
      analyzedAt: Date.now(),
    });
    // Remembered so that a later run with a model fills in the missing summary.
    return { summaryPending: !llmConfig };
  }

  /**
   * Analyze every new or changed file once. With a model, files that were indexed
   * without one are processed too. Returns the number of files processed.
   */
  async function indexChanges(llmConfig) {
    fs.mkdirSync(reportsDir, { recursive: true });
    const state = readJson(statePath, {});
    const changed = getCodeFiles(root)
      .map((file) => ({ file, content: fs.readFileSync(file, 'utf8') }))
      .filter(({ file, content }) => {
        const previous = state[relPath(file)];
        return previous?.hash !== hashContent(content) || Boolean(llmConfig && previous.summaryPending);
      });

    if (changed.length) log(`Indexing ${changed.length} changed file(s)...`);
    for (const [i, { file, content }] of changed.entries()) {
      const rel = relPath(file);
      try {
        const result = await analyzeFile(file, content, llmConfig);
        state[rel] = { hash: hashContent(content), lastAnalyzed: Date.now(), ...result };
        if (!llmConfig) continue; // fast path: persist once, after the loop
        writeJson(statePath, state);
        rebuildKnowledgeGraph(); // incremental, so queries work while indexing is in progress
        log(`(${i + 1}/${changed.length}) ${rel}`);
      } catch (err) {
        log(`Skipped ${rel}: ${err.message}`);
      }
    }
    if (!llmConfig && changed.length) {
      // The state is saved after the graph, so an interrupted run is simply repeated.
      rebuildKnowledgeGraph();
      writeJson(statePath, state);
    }
    return changed.length;
  }

  return { indexChanges };
}

/**
 * Index the repository, then keep watching for changes.
 * @param {object} [options]
 * @param {string} [options.root]  Target repository.
 * @param {boolean} [options.once] Index pending changes and return.
 * @param {boolean} [options.llm]  Set to false to index structure only.
 */
async function startWatcher({ root = process.cwd(), once = false, llm = true } = {}) {
  const llmConfig = llm ? resolveLlmConfig(root) : null;
  const problem = llmConfig && validateConfig(llmConfig);
  if (problem) throw new Error(`${problem}\nTo index without a model, pass --no-llm.`);

  const project = createProject(root);
  const mode = llmConfig ? `Provider: ${llmConfig.provider} · Model: ${llmConfig.model}` : 'LLM: disabled';
  log(`${mode} · Target: ${root}`);

  if (once) {
    const count = await project.indexChanges(llmConfig);
    log(count ? 'Knowledge graph updated.' : 'Knowledge graph is already up to date.');
    return;
  }

  log('Watching for changes. Press Ctrl+C to stop.');
  for (;;) {
    try {
      await project.indexChanges(llmConfig);
    } catch (err) {
      log(`Scan failed, retrying: ${err.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

module.exports = { startWatcher, buildPurposePrompt, PURPOSE_SCHEMA };
