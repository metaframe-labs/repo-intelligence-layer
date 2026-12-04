const fs = require('fs');
const path = require('path');
const detect = require('../lib/detect');

const REPO_ROOT = process.cwd();
const OUTPUT_INDEX_PATH = path.join(REPO_ROOT, 'ai-reports', 'i18n_index.json');

const EXCLUDED_DIRS = detect.EXCLUDED_DIRS;

// Normalize text for matching: lowercase + strip accents/diacritics.
function normalizeText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

// Flatten a nested JSON object into 'a.b.c' form
function flattenObject(obj, prefix = '') {
  let result = {};
  for (const [key, value] of Object.entries(obj || {})) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flattenObject(value, fullKey));
    } else if (typeof value === 'string') {
      result[fullKey] = value;
    }
  }
  return result;
}

// Scan every source file in the project (excluding heavy/irrelevant directories)
function getSourceFiles(dir, fileList = []) {
  return detect.walkFiles(dir, {}, fileList);
}

// Evaluate plain JS object literals of the form `export default { ... }` (as
// used by some language files) without importing them. These files only
// contain string/object literals, no import/require/JSX — so it's safe to
// eval them in isolation via Function.
function evalDefaultExportObject(content) {
  const stripped = content
    .replace(/^\s*export\s+default\s*/m, '')
    .replace(/;\s*$/, '');
  // eslint-disable-next-line no-new-func
  const factory = new Function(`"use strict"; return (${stripped});`);
  return factory();
}

// Locale source discovery now goes through lib/detect.js — fully automatic
// and not tied to any specific project (zero-config).
function discoverLocaleSources() {
  return detect.discoverLocaleSources(REPO_ROOT);
}

function loadLocaleSource(source) {
  const raw = fs.readFileSync(source.filePath, 'utf8');
  if (source.kind === 'json') return JSON.parse(raw);
  if (source.kind === 'tsx-object') return evalDefaultExportObject(raw);
  return {};
}

// Extract every string literal and its line number via regex
function extractStringLiterals(content) {
  const lines = content.split('\n');
  const found = [];
  // Candidate i18n keys inside single quotes, double quotes, or backticks
  const stringRegex = /['"`]([a-zA-Z0-9_\-.]+)['"`]/g;

  lines.forEach((line, lineIndex) => {
    let match;
    while ((match = stringRegex.exec(line)) !== null) {
      found.push({
        value: match[1],
        line: lineIndex + 1
      });
    }
  });

  return found;
}

// Main Indexing Function
function buildI18nIndex() {
  const startTime = Date.now();

  const sources = discoverLocaleSources();
  if (sources.length === 0) {
    console.error(`❌ No translation source found (tried src/i18n/locales, translations/*.json, */app/translations/*.tsx).`);
    return null;
  }

  // 1. Read and flatten the locale files
  const translations = {}; // { 'sos.nonVerbal': { values: { 'root:en': '...' }, usedIn: [] } }
  const knownKeysSet = new Set();
  const scopesSeen = new Set();

  for (const source of sources) {
    scopesSeen.add(source.scope);
    try {
      const raw = loadLocaleSource(source);
      const flat = flattenObject(raw);
      const langTag = `${source.scope}:${source.lang}`;
      for (const [key, value] of Object.entries(flat)) {
        const scopedKey = `${source.scope}/${key}`;
        knownKeysSet.add(key);
        knownKeysSet.add(scopedKey);
        if (!translations[scopedKey]) {
          translations[scopedKey] = { key, scope: source.scope, values: {}, usedIn: [] };
        }
        translations[scopedKey].values[langTag] = value;
      }
    } catch (e) {
      console.warn(`⚠️ Could not read translation source: ${path.relative(REPO_ROOT, source.filePath)} — ${e.message}`);
    }
  }

  // 2. Scan source files and match known keys (whole repo, minus heavy directories)
  const sourceFiles = getSourceFiles(REPO_ROOT);
  const keyUsageMap = new Map(); // key -> Map(relPath -> Set(lines))

  sourceFiles.forEach(absPath => {
    const relPath = path.relative(REPO_ROOT, absPath).replace(/\\/g, '/');
    let content;
    try { content = fs.readFileSync(absPath, 'utf8'); } catch { return; }
    const literals = extractStringLiterals(content);

    literals.forEach(({ value, line }) => {
      if (knownKeysSet.has(value)) {
        if (!keyUsageMap.has(value)) {
          keyUsageMap.set(value, new Map());
        }
        const fileMap = keyUsageMap.get(value);
        if (!fileMap.has(relPath)) {
          fileMap.set(relPath, new Set());
        }
        fileMap.get(relPath).add(line);
      }
    });
  });

  // 3. Build the index data model (both the bare key and the scoped key can match)
  for (const [key, fileMap] of keyUsageMap.entries()) {
    const usedInList = [];
    for (const [file, linesSet] of fileMap.entries()) {
      usedInList.push({ file, lines: Array.from(linesSet).sort((a, b) => a - b) });
    }
    for (const scopedKey of Object.keys(translations)) {
      const entry = translations[scopedKey];
      if (entry.key === key || scopedKey === key) {
        entry.usedIn = usedInList;
      }
    }
  }

  const indexData = {
    generatedAt: Date.now(),
    scopes: [...scopesSeen],
    totalKeys: Object.keys(translations).length,
    totalFilesScanned: sourceFiles.length,
    translations
  };

  const reportsDir = path.dirname(OUTPUT_INDEX_PATH);
  if (!fs.existsSync(reportsDir)) {
    fs.mkdirSync(reportsDir, { recursive: true });
  }

  fs.writeFileSync(OUTPUT_INDEX_PATH, JSON.stringify(indexData, null, 2), 'utf8');
  const elapsed = Date.now() - startTime;
  return { indexData, elapsed };
}

function isIndexStale() {
  if (!fs.existsSync(OUTPUT_INDEX_PATH)) return true;
  const indexMtime = fs.statSync(OUTPUT_INDEX_PATH).mtimeMs;

  function checkStaleDir(dir) {
    if (!fs.existsSync(dir)) return false;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (checkStaleDir(full)) return true;
      } else if (/\.(tsx|ts|jsx|js|json)$/.test(entry.name)) {
        if (fs.statSync(full).mtimeMs > indexMtime) return true;
      }
    }
    return false;
  }

  return checkStaleDir(REPO_ROOT);
}

// CLI Query Interface
function queryI18n(searchTerm) {
  let indexData;
  if (isIndexStale()) {
    const res = buildI18nIndex();
    if (!res) return;
    indexData = res.indexData;
  } else {
    indexData = JSON.parse(fs.readFileSync(OUTPUT_INDEX_PATH, 'utf8'));
  }

  if (!searchTerm || !searchTerm.trim()) {
    console.log(`ℹ️ ${indexData.totalKeys} i18n keys indexed in total. Sources: ${(indexData.scopes || []).join(', ')}`);
    console.log('Usage: node i18n-indexer.js query <text_or_key_to_search>');
    return;
  }

  const normQuery = normalizeText(searchTerm);
  const results = [];

  for (const [scopedKey, data] of Object.entries(indexData.translations)) {
    const normKey = normalizeText(data.key || scopedKey);
    let matched = false;
    let matchField = '';

    if (normKey.includes(normQuery) || normalizeText(scopedKey).includes(normQuery)) {
      matched = true;
      matchField = `key (${scopedKey})`;
    } else {
      for (const [lang, val] of Object.entries(data.values)) {
        if (normalizeText(val).includes(normQuery)) {
          matched = true;
          matchField = `${lang} value ("${val}")`;
          break;
        }
      }
    }

    if (matched) {
      results.push({ scopedKey, data, matchField });
    }
  }

  if (results.length === 0) {
    console.log(`❌ No matching i18n key or translation found for "${searchTerm}".`);
    return;
  }

  console.log(`\n🔍 ${results.length} match(es) found for "${searchTerm}":\n`);
  results.slice(0, 10).forEach(({ scopedKey, data, matchField }) => {
    console.log(`────────────────────────────────────────────────────────`);
    console.log(`🔑 Key: \x1b[36m${scopedKey}\x1b[0m  (Match: ${matchField})`);

    const trVal = data.values[`${data.scope}:tr`] ? `🇹🇷 TR: "${data.values[`${data.scope}:tr`]}"` : '';
    const enVal = data.values[`${data.scope}:en`] ? `🇬🇧 EN: "${data.values[`${data.scope}:en`]}"` : '';
    if (trVal) console.log(`   ${trVal}`);
    if (enVal) console.log(`   ${enVal}`);

    if (data.usedIn && data.usedIn.length > 0) {
      console.log(`   📄 Used in files (${data.usedIn.length}):`);
      data.usedIn.forEach(u => {
        console.log(`      • \x1b[32m${u.file}:${u.lines.join(',')}\x1b[0m`);
      });
    } else {
      console.log(`   ⚪ No direct usage found in code.`);
    }
  });
  console.log(`────────────────────────────────────────────────────────\n`);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const command = args[0] || 'build';

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`
🌐 i18n-indexer.js — Translation Key & Text Search

Usage:
  node .agents/repo-intelligence-layer/scripts/i18n-indexer.js [command] [argument]

Commands:
  query <text>     Reverse search by translated text or key name
  build            Rebuild the i18n index (i18n_index.json)
  help, -h         Show this help text

Supported sources (auto-discovered): src/i18n/locales/*.json, translations/*.json,
*/app/translations/*.tsx (export default {...})
`);
    process.exit(0);
  } else if (command === 'build' || command === 'index') {
    console.log('⚡ Building the i18n index...');
    const res = buildI18nIndex();
    if (res) {
      console.log(`✅ Indexed ${res.indexData.totalKeys} keys across ${res.indexData.totalFilesScanned} files in ${res.elapsed}ms. Sources: ${res.indexData.scopes.join(', ')}`);
      console.log(`📁 Saved to: ${OUTPUT_INDEX_PATH}`);
    }
  } else if (command === 'query' || command === 'find') {
    const queryTerm = args.slice(1).join(' ');
    queryI18n(queryTerm);
  } else {
    // A bare term may have been passed directly
    queryI18n(args.join(' '));
  }
}

module.exports = { buildI18nIndex, queryI18n };
