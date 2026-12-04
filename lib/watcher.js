// lib/watcher.js — headless knowledge-graph indexer.
//
// Scans the target repo's TypeScript and JavaScript sources, writes one JSON sidecar per file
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
const { findModuleReferences } = require('./imports');
const { CODE_FILE_RE, JAVASCRIPT_RE, scriptKind, languageOf, isBundle } = require('./source-files');
const { resolveLlmConfig, resolveConcurrency, validateConfig, generateText, parseJsonResponse } = require('./llm');

const POLL_INTERVAL_MS = 5000;
// While summaries are being generated, the graph is saved at most this often.
const PERSIST_INTERVAL_MS = 2000;
// Bump when the structural analysis changes, so that existing graphs are refreshed.
const ANALYZER_VERSION = 4;
// Shorter files are indexed for their structure but are not worth a model call.
const MIN_SUMMARY_LENGTH = 50;
// Missing summaries are retried. A failing provider is backed off in watch mode and
// skipped for the rest of a pass; a model that keeps answering with unusable output
// for a file is given up on until the file or the model changes.
const MAX_CONSECUTIVE_REQUEST_FAILURES = 3;
const MAX_BAD_RESPONSES = 3;
const RETRY_DELAY_MIN_MS = 30000;
const RETRY_DELAY_MAX_MS = 600000;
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

function getCodeFiles(dir, fileList = [], hidden = false) {
  for (const entry of fs.readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const filePath = path.join(dir, entry);
    if (fs.statSync(filePath).isDirectory()) {
      getCodeFiles(filePath, fileList, hidden || entry.startsWith('.'));
    } else if (CODE_FILE_RE.test(entry)) {
      // JavaScript in dot files and folders is tool configuration, not project source.
      if (JAVASCRIPT_RE.test(entry) && (hidden || entry.startsWith('.') || isBundle(filePath))) continue;
      fileList.push(filePath);
    }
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

// Written through a temporary file, so a concurrent reader never sees half a document.
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(data, null, 2);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text);
  try {
    fs.renameSync(temporary, file);
  } catch {
    // Windows refuses to replace a file that is open elsewhere.
    fs.writeFileSync(file, text);
    fs.rmSync(temporary, { force: true });
  }
}

// Expo Router's file-based convention, derived from the path alone.
function computeRoute(rel, appDirPrefixes) {
  const none = { isRoute: false, isLayout: false, isDynamic: false, route: null };
  const prefix = appDirPrefixes.find((p) => rel.startsWith(p));
  if (!prefix) return none;

  let segment = rel.slice(prefix.length).replace(CODE_FILE_RE, '');
  const baseName = segment.split('/').pop() || '';
  if (baseName.startsWith('_layout')) return { ...none, isLayout: true };
  if (baseName.startsWith('+')) return none; // +not-found, etc.
  if (baseName === 'index') segment = segment.slice(0, -'index'.length).replace(/\/$/, '');

  return { isRoute: true, isLayout: false, isDynamic: /\[.+\]/.test(segment), route: '/' + segment };
}

function baseFacts(filePath, content) {
  return {
    language: languageOf(filePath),
    lines: content.split('\n').length,
    jsx: false, imports: 0, exports: 0, functions: 0, hooks: 0, components: 0,
  };
}

function analyzeWithAst(filePath, content) {
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind(filePath));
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

/** @returns {Promise<{purpose: string|null, failure: null|'request'|'response'}>} */
async function describePurpose(llmConfig, rel, facts, dependencies) {
  const prompt = buildPurposePrompt(rel, facts, dependencies);
  let response;
  try {
    response = await generateText(llmConfig, { prompt, schema: PURPOSE_SCHEMA });
  } catch (err) {
    log(`LLM request failed for ${rel}: ${err.message}`);
    return { purpose: null, failure: 'request' };
  }
  try {
    const { purpose } = parseJsonResponse(response);
    if (typeof purpose !== 'string' || !purpose.trim()) throw new Error('The "purpose" field is missing');
    return { purpose: purpose.trim(), failure: null };
  } catch (err) {
    log(`Unusable LLM response for ${rel}: ${err.message}`);
    return { purpose: null, failure: 'response' };
  }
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

function currentCommit(root) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'unknown'; // not a git repository, or no commit yet
  }
}

function createProject(root) {
  const reportsDir = path.join(root, 'ai-reports');
  const statePath = path.join(reportsDir, '.state.json');
  const graphPath = path.join(reportsDir, 'knowledge_graph.json');
  const relPath = (file) => path.relative(root, file).replace(/\\/g, '/');
  const appDirPrefixes = discoverAppRoots(root).map((r) => relPath(r.dir) + '/');
  const aliases = loadPathAliases(root);

  const gitCommit = currentCommit(root);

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
      // As TypeScript does: sources win over JavaScript, and an ESM-style import of
      // "x.js" refers to "x.ts" when that exists.
      const stem = base.replace(/\.[mc]?jsx?$/, '');
      const candidates = [
        ...(stem === base ? [base] : [`${stem}.ts`, `${stem}.tsx`, base]),
        ...['.ts', '.tsx', '.d.ts', '.js', '.jsx'].map((ext) => base + ext),
        ...['.ts', '.tsx', '.js', '.jsx'].map((ext) => path.join(base, 'index' + ext)),
      ];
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
    writeJson(graphPath, { generatedAt: Date.now(), nodes });
  }

  const sidecarPath = (rel) => path.join(reportsDir, `${rel}.json`);

  // Delete what was generated for a source file, then any directory left empty.
  function removeReports(rel) {
    fs.rmSync(sidecarPath(rel), { force: true });
    fs.rmSync(path.join(reportsDir, `${rel}.md`), { force: true }); // written by older versions
    for (let dir = path.dirname(sidecarPath(rel)); dir.startsWith(reportsDir + path.sep); dir = path.dirname(dir)) {
      if (!fs.existsSync(dir) || fs.readdirSync(dir).length) break;
      fs.rmdirSync(dir);
    }
  }

  // Sidecars whose source is gone, even when the state file no longer mentions them.
  // Other JSON files in ai-reports/ are left alone.
  function findOrphanSidecars(existing) {
    return getSidecars(reportsDir)
      .map((file) => ({ file, data: readJson(file, null) }))
      .filter(({ file, data }) => data?.identity?.fileHash && typeof data.file === 'string'
        && file === sidecarPath(data.file) && !existing.has(data.file))
      .map(({ data }) => data.file);
  }

  let swept = false;

  // Forget deleted and moved files. The full sidecar sweep runs once per process.
  function prune(state, existing) {
    const gone = new Set(Object.keys(state).filter((rel) => !existing.has(rel)));
    if (!swept) for (const rel of findOrphanSidecars(existing)) gone.add(rel);
    swept = true;
    for (const rel of gone) {
      removeReports(rel);
      delete state[rel];
    }
    return gone.size;
  }

  /**
   * Write the sidecar for one file. Without a model the summary is left empty.
   * @returns {Promise<null|{failure: null|'request'|'response'}>} null when no model call applies.
   */
  async function analyzeFile(file, content, llmConfig, knownPurpose = null) {
    const rel = relPath(file);
    if (!content.trim()) {
      removeReports(rel);
      return null;
    }
    const summarizable = content.trim().length >= MIN_SUMMARY_LENGTH;

    const dependencies = [...new Set(findModuleReferences(file, content).map(({ spec }) => resolveImport(file, spec) ?? spec))];
    const facts = safeAnalyzeWithAst(file, content);
    const framework = dependencies.some((d) => d.startsWith('react-native'))
      ? 'React Native'
      : dependencies.some((d) => d === 'react' || d.startsWith('react/')) ? 'React' : facts.objective.language.split(' ')[0];
    const { purpose, failure } = llmConfig && summarizable
      ? await describePurpose(llmConfig, rel, facts, dependencies)
      : { purpose: null, failure: null };

    writeJson(path.join(reportsDir, `${rel}.json`), {
      file: rel,
      objective: { ...facts.objective, framework, ...computeRoute(rel, appDirPrefixes) },
      // A failed or skipped request never erases an existing summary.
      semantic: { purpose: purpose ?? knownPurpose },
      graph: { dependencies, calls: facts.calls, renders: facts.renders },
      entities: facts.entities,
      identity: { analysisId: randomUUID(), fileHash: hashContent(content), gitCommit },
      analyzedAt: Date.now(),
    });
    return summarizable ? { failure } : null;
  }

  // Versions up to 1.3.0 did not record failed summaries; recover them from the sidecars.
  function adoptLegacyEntries(state) {
    let adopted = false;
    for (const [rel, entry] of Object.entries(state)) {
      if (entry.summaryPending !== undefined) continue;
      adopted = true;
      const sidecar = readJson(path.join(reportsDir, `${rel}.json`), null);
      entry.summaryPending = Boolean(sidecar && !sidecar.semantic?.purpose);
    }
    return adopted;
  }

  const readPurpose = (rel) => readJson(path.join(reportsDir, `${rel}.json`), null)?.semantic?.purpose ?? null;

  /**
   * Index every new or changed file once. With a model, also fill in summaries that
   * are still missing, whether they were skipped (--no-llm) or failed earlier.
   * @param {object|null} llmConfig
   * @param {object} [options]
   * @param {boolean} [options.retry] Include unchanged files that lack a summary.
   * @param {number} [options.concurrency] Files processed in parallel.
   */
  async function indexChanges(llmConfig, { retry = true, concurrency = 1 } = {}) {
    fs.mkdirSync(reportsDir, { recursive: true });
    const state = readJson(statePath, {});
    const adopted = adoptLegacyEntries(state);
    const model = llmConfig && `${llmConfig.provider}:${llmConfig.model}`;
    const gaveUp = (entry) => entry.badModel === model && entry.badResponses >= MAX_BAD_RESPONSES;

    const files = getCodeFiles(root);
    const existing = new Set(files.map(relPath));
    const removed = prune(state, existing);
    // Adding or removing a file can change where unchanged files' imports resolve.
    const fileSetChanged = removed > 0 || files.some((file) => !state[relPath(file)]);

    const queue = files
      .map((file) => {
        const content = fs.readFileSync(file, 'utf8');
        const hash = hashContent(content);
        const previous = state[relPath(file)];
        const changed = previous?.hash !== hash;
        return { file, content, hash, previous, changed, outdated: !changed && (fileSetChanged || previous.analyzer !== ANALYZER_VERSION) };
      })
      .map((item) => ({
        ...item,
        wantsSummary: Boolean(llmConfig && !item.changed && retry && item.previous.summaryPending && !gaveUp(item.previous)),
      }))
      .filter((item) => item.changed || item.outdated || item.wantsSummary)
      // Changed files first, then the retries that have waited longest.
      .sort((a, b) => b.changed - a.changed || (a.previous?.triedAt || 0) - (b.previous?.triedAt || 0));

    const result = { processed: 0, removed, succeeded: 0, failed: 0, requestFailed: false };
    let consecutiveFailures = 0;
    let unsaved = removed > 0 || !fs.existsSync(graphPath);
    let persistedAt = 0;
    let completed = 0;
    // The state is saved after the graph, so an interrupted run is simply repeated.
    const persist = () => {
      rebuildKnowledgeGraph();
      writeJson(statePath, state);
      persistedAt = Date.now();
      unsaved = false;
    };

    if (removed) log(`Removed ${removed} deleted file(s) from the graph.`);
    const pendingWork = queue.filter((item) => item.changed || item.wantsSummary).length;
    if (pendingWork) log(`Indexing ${pendingWork} file(s)...`);
    async function processFile({ file, content, hash, previous, changed, outdated, wantsSummary }) {
      const rel = relPath(file);
      const providerDown = consecutiveFailures >= MAX_CONSECUTIVE_REQUEST_FAILURES;
      // An unchanged file is only re-read to add a summary or to refresh its structure.
      const refreshOnly = !changed && (!wantsSummary || providerDown);
      if (refreshOnly && !outdated) return;
      const activeConfig = providerDown || refreshOnly ? null : llmConfig;

      try {
        if (refreshOnly) {
          // New structural facts, same content: the existing summary stays valid.
          await analyzeFile(file, content, null, readPurpose(rel));
          state[rel] = { ...previous, analyzer: ANALYZER_VERSION };
          result.processed++;
          unsaved = true;
          return;
        }
        // The previous summary is kept until a new one has been generated.
        const outcome = await analyzeFile(file, content, activeConfig, readPurpose(rel));
        const entry = { hash, analyzer: ANALYZER_VERSION, lastAnalyzed: Date.now(), summaryPending: Boolean(outcome && (!activeConfig || outcome.failure)) };
        if (!changed && previous.badModel) Object.assign(entry, { badModel: previous.badModel, badResponses: previous.badResponses });

        if (outcome && activeConfig) {
          entry.triedAt = Date.now();
          if (outcome.failure === 'request') {
            result.requestFailed = true;
            consecutiveFailures++;
            if (consecutiveFailures === MAX_CONSECUTIVE_REQUEST_FAILURES) {
              log('The provider keeps failing. Indexing the remaining changes without summaries.');
            }
          } else {
            consecutiveFailures = 0;
          }
          if (outcome.failure === 'response') {
            entry.badResponses = (entry.badModel === model ? entry.badResponses : 0) + 1;
            entry.badModel = model;
          } else if (!outcome.failure) {
            delete entry.badModel;
            delete entry.badResponses;
            result.succeeded++;
          }
          if (outcome.failure) result.failed++;
        }

        state[rel] = entry;
        result.processed++;
        unsaved = true;
        if (activeConfig && outcome) {
          // Saved as it goes, so queries work while slow model calls are in progress.
          if (Date.now() - persistedAt >= PERSIST_INTERVAL_MS) persist();
          log(`(${++completed}/${queue.length}) ${rel}`);
        }
      } catch (err) {
        log(`Skipped ${rel}: ${err.message}`);
      }
    }

    // Workers take files in queue order, so changed files still come first.
    let next = 0;
    const worker = async () => {
      while (next < queue.length) await processFile(queue[next++]);
    };
    await Promise.all(Array.from({ length: llmConfig ? concurrency : 1 }, worker));
    if (unsaved) persist();
    else if (adopted) writeJson(statePath, state);

    const pending = Object.values(state).filter((entry) => entry.summaryPending);
    result.abandoned = model ? pending.filter(gaveUp).length : 0;
    result.retryable = pending.length - result.abandoned;
    return result;
  }

  /**
   * Mark every indexed file to be analyzed again. The request is saved, so an
   * interrupted run resumes where it stopped.
   * @param {boolean} summaries Also regenerate the summaries.
   * @returns {number} Files marked.
   */
  function requestReindex(summaries) {
    const state = readJson(statePath, {});
    adoptLegacyEntries(state);
    const entries = Object.values(state);
    for (const entry of entries) {
      entry.analyzer = 0;
      if (!summaries) continue;
      entry.summaryPending = true;
      delete entry.badModel;
      delete entry.badResponses;
      delete entry.triedAt;
    }
    if (entries.length) writeJson(statePath, state);
    return entries.length;
  }

  return { indexChanges, requestReindex };
}

/**
 * List the files whose current content differs from what the graph was built
 * from, including new and deleted ones. Modification times are ignored: copying
 * or checking out a repository changes them without changing any content.
 * @param {object} nodes The graph's nodes.
 */
function findOutdatedFiles(root, nodes) {
  const present = new Set();
  const outdated = [];
  for (const file of getCodeFiles(root)) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    present.add(rel);
    const content = fs.readFileSync(file, 'utf8');
    // Empty files have no node.
    if (nodes[rel] ? nodes[rel].identity?.fileHash !== hashContent(content) : content.trim()) outdated.push(rel);
  }
  return outdated.concat(Object.keys(nodes).filter((rel) => !present.has(rel)));
}

/**
 * Bring the structure of an existing graph up to date without calling a model.
 * A graph is only created from scratch in a directory that looks like a
 * TypeScript or JavaScript project, so that a server started elsewhere (such as
 * a home directory) never indexes it.
 * @returns {Promise<object|null>} null when the directory was left alone.
 */
async function refreshGraph(root = process.cwd()) {
  const has = (...parts) => fs.existsSync(path.join(root, ...parts));
  if (!has('ai-reports', 'knowledge_graph.json') && !has('package.json') && !has('tsconfig.json')) return null;
  return createProject(root).indexChanges(null);
}

/**
 * Index the repository, then keep watching for changes.
 * @param {object} [options]
 * @param {string} [options.root]  Target repository.
 * @param {boolean} [options.once] Index pending changes and return.
 * @param {boolean} [options.llm]  Set to false to index structure only.
 * @param {boolean} [options.reindex] Analyze every file again, and regenerate
 *   the summaries when a model is used.
 */
async function startWatcher({ root = process.cwd(), once = false, llm = true, reindex = false } = {}) {
  const llmConfig = llm ? resolveLlmConfig(root) : null;
  const problem = llmConfig && validateConfig(llmConfig);
  if (problem) throw new Error(`${problem}\nTo index without a model, pass --no-llm.`);

  const concurrency = llmConfig ? resolveConcurrency(llmConfig) : 1;
  const project = createProject(root);
  const mode = llmConfig ? `Provider: ${llmConfig.provider} · Model: ${llmConfig.model} · Parallel requests: ${concurrency}` : 'LLM: disabled';
  log(`${mode} · Target: ${root}`);

  if (reindex) {
    const count = project.requestReindex(Boolean(llmConfig));
    log(`Reindexing ${count} file(s)${llmConfig ? ' and regenerating their summaries' : ''}.`);
  }

  if (once) {
    const result = await project.indexChanges(llmConfig, { concurrency });
    log(result.processed || result.removed ? 'Knowledge graph updated.' : 'Knowledge graph is already up to date.');
    if (llmConfig && result.retryable) log(`${result.retryable} file(s) are still waiting for a summary. Run again to retry.`);
    if (result.abandoned) log(`${result.abandoned} file(s) got unusable output ${MAX_BAD_RESPONSES} times. Try another model with --model.`);
    return;
  }

  log('Watching for changes. Press Ctrl+C to stop.');
  let retryDelay = 0;
  let retryAt = 0;
  for (;;) {
    try {
      const result = await project.indexChanges(llmConfig, { retry: Date.now() >= retryAt, concurrency });
      if (result.requestFailed) {
        retryDelay = Math.min(retryDelay * 2 || RETRY_DELAY_MIN_MS, RETRY_DELAY_MAX_MS);
        retryAt = Date.now() + retryDelay;
        log(`Retrying missing summaries in ${retryDelay / 1000}s.`);
      } else if (result.succeeded) {
        retryDelay = 0;
        retryAt = 0;
      }
    } catch (err) {
      log(`Scan failed, retrying: ${err.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

module.exports = { startWatcher, refreshGraph, findOutdatedFiles, buildPurposePrompt, PURPOSE_SCHEMA };
