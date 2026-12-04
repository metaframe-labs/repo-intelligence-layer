// lib/detect.js — zero-config project detection layer.
//
// Every script takes the target project's root from process.cwd() and uses
// this module to discover that project's actual directory structure (app
// roots, source directories, translation sources) IN CODE — it never
// assumes a fixed "src/" or "app/" layout. This is what lets the package
// run on different React Native / Expo / TypeScript projects without any
// configuration file.

const fs = require('fs');
const path = require('path');

const EXCLUDED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn',
  '.expo', '.next', '.turbo', '.cache', '.vscode', '.idea',
  'dist', 'build', 'out', 'coverage', 'android', 'ios', 'web-build',
  'ai-reports', '.agents',
]);

// Subdirectory names that, even inside an app/ (or sub-app's app/) tree, are
// treated as co-located helper modules rather than routes — some projects
// organize non-route code under these names even though they sit alongside
// real route files.
const NON_ROUTE_DIR_NAMES = new Set([
  'context', 'hooks', 'screens', 'components', 'constants', 'utils', 'models',
  'services', 'store', 'translations', 'types', '__tests__', 'assets', 'styles', 'lib',
]);

// Top-level directory names that are unlikely to hold source code and should
// be left out of scan scope (used by the auto-discovery that replaces a fixed
// SRC_DIRS list).
const NON_SOURCE_DIR_NAMES = new Set([
  'docs', 'doc', 'public', 'static', 'assets', 'scripts', 'bin',
  'migrations', 'supabase', 'patches', 'fastlane', '__mocks__', '__snapshots__',
]);

const SOURCE_FILE_RE = /\.(tsx?|jsx?)$/;

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function readDirSafe(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function walkFiles(dir, opts = {}, fileList = [], depth = 0) {
  const { exts = SOURCE_FILE_RE, maxDepth = Infinity, maxFiles = Infinity } = opts;
  if (fileList.length >= maxFiles || depth > maxDepth) return fileList;
  for (const entry of readDirSafe(dir)) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, opts, fileList, depth + 1);
    } else if (exts.test(entry.name)) {
      fileList.push(full);
    }
    if (fileList.length >= maxFiles) break;
  }
  return fileList;
}

function relPath(repoRoot, p) {
  return path.relative(repoRoot, p).replace(/\\/g, '/');
}

// ─── Project kind detection ──────────────────────────────────────────────────

function readPackageJson(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return null; }
}

function detectProjectKind(repoRoot) {
  const pkg = readPackageJson(repoRoot) || {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const hasExpoRouter = !!deps['expo-router'] || isDir(path.join(repoRoot, 'app')) && fs.existsSync(path.join(repoRoot, 'app.json')) || fs.existsSync(path.join(repoRoot, 'app.config.js')) || fs.existsSync(path.join(repoRoot, 'app.config.ts'));
  const hasExpo = !!deps['expo'];
  const hasReactNative = !!deps['react-native'];
  const hasReactNavigation = !!deps['@react-navigation/native'];
  const hasTypeScript = !!deps['typescript'] || fs.existsSync(path.join(repoRoot, 'tsconfig.json'));
  return {
    hasExpoRouter, hasExpo, hasReactNative, hasReactNavigation, hasTypeScript,
    name: pkg.name || path.basename(repoRoot),
  };
}

// ─── Discover app/ roots (Expo Router file-based routing) ──────────────────
// Looks for an 'app/' directory at the repo root and inside every top-level
// sub-project (whether or not it has its own package.json, anything outside
// node_modules). This automatically catches sub-apps in a monorepo (e.g. a
// "lite" variant living alongside the main app).
function discoverAppRoots(repoRoot) {
  const roots = [];
  const rootApp = path.join(repoRoot, 'app');
  if (isDir(rootApp)) roots.push({ scope: 'root', dir: rootApp });

  for (const entry of readDirSafe(repoRoot)) {
    if (!entry.isDirectory() || EXCLUDED_DIRS.has(entry.name)) continue;
    const subApp = path.join(repoRoot, entry.name, 'app');
    if (isDir(subApp)) roots.push({ scope: entry.name, dir: subApp });
  }
  return roots;
}

// Finds the entry file for projects that use classic (non-file-based)
// navigation via App.tsx/App.js + @react-navigation.
function discoverReactNavigationEntry(repoRoot) {
  const candidates = ['App.tsx', 'App.ts', 'App.jsx', 'App.js'];
  for (const c of candidates) {
    const full = path.join(repoRoot, c);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

// ─── Discover source directories (for theme/emoji/code-health scans) ───────
// Instead of a fixed SRC_DIRS list: any folder at the repo root (or inside a
// sub-project) that contains at least one .ts/.tsx/.js/.jsx file anywhere
// below it counts as a "source directory". This automatically covers app/,
// components/, src/, lib/, packages/*/src, and any other convention.
function hasAnySourceFile(dir, maxFiles = 1) {
  return walkFiles(dir, { maxFiles }).length > 0;
}

function discoverSourceDirs(repoRoot) {
  const dirs = [];
  const seen = new Set();

  function addIfSource(full) {
    if (seen.has(full) || !isDir(full)) return;
    if (hasAnySourceFile(full)) {
      dirs.push(full);
      seen.add(full);
    }
  }

  function scanLevel(baseDir, { skipOwnSubprojects = false } = {}) {
    for (const entry of readDirSafe(baseDir)) {
      if (!entry.isDirectory() || EXCLUDED_DIRS.has(entry.name) || NON_SOURCE_DIR_NAMES.has(entry.name)) continue;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(baseDir, entry.name);
      // This is the root of a sub-project with its own package.json — its
      // source directories get added separately, one level deeper, by the
      // loop below. Adding it here as a plain directory too would scan the
      // same files twice (once by recursing into the root, once by adding
      // its inner directory directly) and double-count violations.
      if (skipOwnSubprojects && readPackageJson(full)) continue;
      addIfSource(full);
    }
  }

  scanLevel(repoRoot, { skipOwnSubprojects: true });

  // Sub-project/monorepo members: also discover the source directories
  // INSIDE each top-level folder that has its own package.json, one level deep
  // (e.g. a sibling app's own app/ directory).
  for (const entry of readDirSafe(repoRoot)) {
    if (!entry.isDirectory() || EXCLUDED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const sub = path.join(repoRoot, entry.name);
    if (readPackageJson(sub)) scanLevel(sub);
  }

  return dirs;
}

// ─── Discover translation (i18n) sources ────────────────────────────────────
// Supported conventions (auto-detected, none is assumed by default):
//   - src/i18n/locales/*.json              (or i18n/locales, locales/)
//   - translations/*.json                  (flat)
//   - translations/<lang>/translation.json (i18next folder convention)
//   - */app/translations/*.tsx|ts          (export default {...})
const LOCALE_DIR_NAMES = ['translations', 'locales', path.join('i18n', 'locales'), 'lang', 'languages'];

function discoverLocaleSources(repoRoot) {
  const sources = [];

  function scanFlatJsonDir(dir, scope) {
    if (!isDir(dir)) return;
    for (const f of readDirSafe(dir)) {
      if (f.isFile() && f.name.endsWith('.json')) {
        sources.push({ scope, lang: path.basename(f.name, '.json'), filePath: path.join(dir, f.name), kind: 'json' });
      } else if (f.isDirectory() && !EXCLUDED_DIRS.has(f.name)) {
        // i18next folder convention: <dir>/<lang>/translation.json
        const nested = path.join(dir, f.name, 'translation.json');
        if (fs.existsSync(nested)) {
          sources.push({ scope, lang: f.name, filePath: nested, kind: 'json' });
        }
      }
    }
  }

  function scanTsxObjectDir(dir, scope) {
    if (!isDir(dir)) return;
    for (const f of readDirSafe(dir)) {
      if (!f.isFile() || f.name === 'index.tsx' || f.name === 'index.ts') continue;
      if (/\.(tsx|ts)$/.test(f.name)) {
        sources.push({ scope, lang: path.basename(f.name).replace(/\.(tsx|ts)$/, ''), filePath: path.join(dir, f.name), kind: 'tsx-object' });
      }
    }
  }

  function scanRoot(root, scope) {
    for (const name of LOCALE_DIR_NAMES) {
      const dir = path.join(root, name);
      if (!isDir(dir)) continue;
      scanFlatJsonDir(dir, scope);
      // The same directory may also hold .tsx/.ts object-literal files (e.g. translations/*.tsx)
      scanTsxObjectDir(dir, scope);
    }
  }

  scanRoot(repoRoot, 'root');
  // Each app/ root's own translations/locales directory (e.g. a sub-app's app/translations)
  for (const { scope, dir } of discoverAppRoots(repoRoot)) {
    scanRoot(dir, scope);
  }
  // Translation directories at the root level of sub-projects
  for (const entry of readDirSafe(repoRoot)) {
    if (!entry.isDirectory() || EXCLUDED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    if (!readPackageJson(path.join(repoRoot, entry.name))) continue;
    scanRoot(path.join(repoRoot, entry.name), entry.name);
  }

  // Dedup (the same filePath can be reached via more than one scan path)
  const dedup = new Map();
  for (const s of sources) dedup.set(s.filePath, s);
  return [...dedup.values()];
}

module.exports = {
  EXCLUDED_DIRS,
  NON_ROUTE_DIR_NAMES,
  SOURCE_FILE_RE,
  isDir,
  readDirSafe,
  walkFiles,
  relPath,
  readPackageJson,
  detectProjectKind,
  discoverAppRoots,
  discoverReactNavigationEntry,
  discoverSourceDirs,
  discoverLocaleSources,
};
