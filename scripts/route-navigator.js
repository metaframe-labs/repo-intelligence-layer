/**
 * route-navigator.js — Expo Router File-Based Route Map
 *
 * Scans the files inside app/ (and any sub-app's app/ directory) according
 * to Expo Router's file-based routing rules: (group) segments, [dynamic] /
 * [...catchAll] params, _layout.tsx hierarchy, and special files like
 * +not-found. It also scans the whole repo for router.push/replace/
 * navigate() calls and <Link href=...> usage to figure out where each route
 * is opened from (callers).
 *
 * Commands:
 *   node scripts/route-navigator.js               → full route map
 *   node scripts/route-navigator.js map           → full route map
 *   node scripts/route-navigator.js screen <name> → single-screen detail
 *   node scripts/route-navigator.js callers <name>→ who navigates to this screen?
 *   node scripts/route-navigator.js params <name> → this screen's expected params
 *   node scripts/route-navigator.js tree          → hierarchical tree view
 */

const fs = require('fs');
const path = require('path');
const detect = require('../lib/detect');

const REPO_ROOT = process.cwd();
const ROUTE_CACHE = path.join(REPO_ROOT, 'ai-reports', 'route_map.json');
const EXCLUDED_DIRS = detect.EXCLUDED_DIRS;
const NON_ROUTE_DIR_NAMES = detect.NON_ROUTE_DIR_NAMES;

// ─── Auto-discover Expo Router roots (root app/ + each sub-app's app/) ──────
function discoverAppRoots() {
  return detect.discoverAppRoots(REPO_ROOT);
}

function walkFiles(dir, fileList = []) {
  return detect.walkFiles(dir, {}, fileList);
}

function relPath(p) {
  return path.relative(REPO_ROOT, p).replace(/\\/g, '/');
}

// ─── Derive Expo Router route info from a file path ─────────────────────────
function fileToRouteInfo(appDir, absFile, scope) {
  const relFromApp = path.relative(appDir, absFile).replace(/\\/g, '/').replace(/\.(tsx|ts|jsx|js)$/, '');
  const segments = relFromApp.split('/');
  const baseName = segments[segments.length - 1];

  const isLayout = baseName === '_layout';
  const isNotFound = baseName.startsWith('+');
  const isApiRoute = baseName.endsWith('+api');
  // Helper modules co-located inside app/ by convention (context/hooks/screens
  // etc.) are not real Expo Router routes — we exclude them by directory name,
  // independent of whether they have a default export.
  const isNonRouteHelper = segments.slice(0, -1).some(s => NON_ROUTE_DIR_NAMES.has(s));

  // Drop a trailing "index" segment (it maps to the folder's own route).
  let urlParts = segments.filter(s => !/^\(.+\)$/.test(s));
  if (urlParts[urlParts.length - 1] === 'index') urlParts = urlParts.slice(0, -1);

  const dynamicParams = [];
  for (const seg of segments) {
    const catchAll = seg.match(/^\[\.\.\.(.+)\]$/);
    const dynamic = seg.match(/^\[(.+)\]$/);
    if (catchAll) dynamicParams.push({ name: catchAll[1], catchAll: true });
    else if (dynamic) dynamicParams.push({ name: dynamic[1], catchAll: false });
  }

  const routePath = '/' + urlParts.join('/');
  const groupPath = '/' + segments.join('/'); // includes (group) segments, reflects the file hierarchy

  return {
    scope,
    file: relPath(absFile),
    segments,
    isLayout,
    isNotFound,
    isApiRoute,
    isNonRouteHelper,
    isDynamic: dynamicParams.length > 0,
    dynamicParams,
    routePath: routePath === '' ? '/' : routePath,
    groupPath,
  };
}

// ─── Find navigate/push/replace/<Link href> calls across the whole repo ────
function parseNavigationCalls(allFiles) {
  const callers = []; // { targetRaw, callerFile, line, kind }
  const callRegexes = [
    { kind: 'router.push', re: /router\.push\(\s*(['"`])([^'"`]+)\1/g },
    { kind: 'router.replace', re: /router\.replace\(\s*(['"`])([^'"`]+)\1/g },
    { kind: 'router.navigate', re: /router\.navigate\(\s*(['"`])([^'"`]+)\1/g },
    { kind: 'navigation.navigate', re: /navigation\.navigate\(\s*(['"`])([^'"`]+)\1/g },
    { kind: 'Link href', re: /<Link\s+[^>]*?href=\{?\s*(['"`])([^'"`]+)\1/g },
  ];

  for (const absPath of allFiles) {
    const rel = relPath(absPath);
    let content;
    try { content = fs.readFileSync(absPath, 'utf8'); } catch { continue; }
    const lines = content.split('\n');

    lines.forEach((line, idx) => {
      for (const { kind, re } of callRegexes) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(line)) !== null) {
          callers.push({ targetRaw: m[2], callerFile: rel, line: idx + 1, kind });
        }
      }
      // Dynamic push via template literal: router.push(`/note/${id}`)
      const tmplMatch = line.match(/router\.(push|replace|navigate)\(\s*`([^`]+)`/);
      if (tmplMatch) {
        callers.push({ targetRaw: tmplMatch[2], callerFile: rel, line: idx + 1, kind: `router.${tmplMatch[1]} (template)` });
      }
    });
  }
  return callers;
}

// Match a route pattern (e.g. /note/[id]) against a call target (e.g. /note/42 or /note/${id}).
function matchesRoute(routePath, targetRaw) {
  if (!targetRaw) return false;
  const target = targetRaw.split('?')[0].replace(/\/$/, '') || '/';
  const pattern = routePath.replace(/\/$/, '') || '/';
  const regexSrc = '^' + pattern
    .split('/')
    .map(seg => {
      if (/^\[\.\.\..+\]$/.test(seg)) return '.*';
      if (/^\[.+\]$/.test(seg)) return '[^/]+';
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/') + '$';
  const normalizedTarget = target.replace(/\$\{[^}]+\}/g, '__DYNAMIC__');
  try {
    return new RegExp(regexSrc).test(normalizedTarget) || new RegExp(regexSrc.replace(/\[\^\/\]\+/g, '__DYNAMIC__')).test(normalizedTarget);
  } catch {
    return false;
  }
}

// ─── Extract a screen's expected params (from its file name + usage scan) ──
function parseScreenParams(screen) {
  const params = new Set(screen.dynamicParams.map(p => p.name));
  const absPath = path.join(REPO_ROOT, screen.file);
  if (fs.existsSync(absPath)) {
    let content;
    try { content = fs.readFileSync(absPath, 'utf8'); } catch { content = ''; }

    const destructMatch = content.match(/const\s*\{([^}]+)\}\s*=\s*use(?:Local|Global)?SearchParams/);
    if (destructMatch) {
      for (const p of destructMatch[1].split(',')) {
        const name = p.trim().split(':')[0].trim().replace('?', '');
        if (name) params.add(name);
      }
    }
    for (const m of content.matchAll(/(?:params|searchParams)\??\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      params.add(m[1]);
    }
    const genericMatch = content.match(/use(?:Local|Global)?SearchParams<\{([^}]+)\}>/);
    if (genericMatch) {
      for (const p of genericMatch[1].split(/[,;]/)) {
        const name = p.trim().split(':')[0].trim().replace('?', '');
        if (name) params.add(name);
      }
    }
  }
  return [...params];
}

// ─── React Navigation fallback (for projects that don't use Expo Router) ───
// If no app/ directory is found, scan App.tsx/App.js for <Stack.Screen>/
// <Tab.Screen> definitions and derive a classic React Navigation route map.
function resolveComponentFileGeneric(componentName) {
  for (const dir of detect.discoverSourceDirs(REPO_ROOT)) {
    for (const ext of ['.tsx', '.ts', '.jsx', '.js']) {
      const candidate = path.join(dir, `${componentName}${ext}`);
      if (fs.existsSync(candidate)) return relPath(candidate);
    }
    const nested = walkFiles(dir).find(f => path.basename(f).replace(/\.(tsx|ts|jsx|js)$/, '') === componentName);
    if (nested) return relPath(nested);
  }
  return null;
}

function parseReactNavigationScreens(filePath, scope) {
  if (!fs.existsSync(filePath)) return [];
  const content = fs.readFileSync(filePath, 'utf8');
  const screens = [];
  const screenRegex = /<(?:Stack|Tab|Drawer)\.Screen\s+([^/]*?)(?:\/>|>)/gs;
  let match;
  while ((match = screenRegex.exec(content)) !== null) {
    const block = match[1];
    const nameMatch = block.match(/name=["']([^"']+)["']/);
    const componentMatch = block.match(/component=\{([A-Za-z0-9_]+)\}/);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    const component = componentMatch ? componentMatch[1] : null;
    const componentFile = component ? resolveComponentFileGeneric(component) : null;
    screens.push({
      scope,
      file: componentFile || relPath(filePath),
      segments: [name],
      isLayout: false,
      isNotFound: false,
      isApiRoute: false,
      isNonRouteHelper: false,
      isDynamic: false,
      dynamicParams: [],
      routePath: name,
      groupPath: name,
    });
  }
  return screens;
}

function parseReactNavigationParams(screen) {
  const params = new Set();
  const absPath = path.join(REPO_ROOT, screen.file);
  if (!fs.existsSync(absPath)) return [];
  let content;
  try { content = fs.readFileSync(absPath, 'utf8'); } catch { return []; }
  for (const m of content.matchAll(/route\.params\??\.([A-Za-z_][A-Za-z0-9_]*)/g)) params.add(m[1]);
  const destructMatch = content.match(/const\s*\{([^}]+)\}\s*=\s*route\.params/);
  if (destructMatch) {
    for (const p of destructMatch[1].split(',')) {
      const name = p.trim().split(':')[0].trim().replace('?', '');
      if (name) params.add(name);
    }
  }
  return [...params];
}

function buildReactNavigationRouteMap(entryFile) {
  const screens = parseReactNavigationScreens(entryFile, 'root');
  const allRepoFiles = walkFiles(REPO_ROOT);
  const navCalls = parseNavigationCalls(allRepoFiles);

  for (const screen of screens) {
    screen.callers = navCalls.filter(c => c.targetRaw === screen.routePath && c.kind.startsWith('navigation.navigate'));
    screen.params = parseReactNavigationParams(screen);
  }

  const matchedTargets = new Set();
  for (const s of screens) for (const c of s.callers) matchedTargets.add(`${c.callerFile}:${c.line}`);
  const unmatchedCalls = navCalls.filter(c => !matchedTargets.has(`${c.callerFile}:${c.line}`));

  const result = {
    mode: 'react-navigation',
    generatedAt: new Date().toISOString(),
    scopes: ['root'],
    screens,
    layouts: [],
    helpers: [],
    unmatchedCalls,
  };
  try {
    if (!fs.existsSync(path.dirname(ROUTE_CACHE))) fs.mkdirSync(path.dirname(ROUTE_CACHE), { recursive: true });
    fs.writeFileSync(ROUTE_CACHE, JSON.stringify(result, null, 2), 'utf8');
  } catch {}
  return result;
}

// ─── Main data structure ─────────────────────────────────────────────────────
function buildRouteMap() {
  const roots = discoverAppRoots();
  if (roots.length === 0) {
    const entryFile = detect.discoverReactNavigationEntry(REPO_ROOT);
    if (entryFile) {
      console.error(`[info] no app/ directory — using React Navigation mode (${relPath(entryFile)})`);
      return buildReactNavigationRouteMap(entryFile);
    }
    console.error(`Neither app/ (Expo Router) nor App.tsx (React Navigation) was found. Cannot build a route map.`);
    process.exit(1);
  }

  const screens = [];
  for (const { scope, dir } of roots) {
    const files = walkFiles(dir);
    for (const f of files) {
      screens.push(fileToRouteInfo(dir, f, scope));
    }
  }

  const realScreens = screens.filter(s => !s.isLayout && !s.isNotFound && !s.isNonRouteHelper);
  const layouts = screens.filter(s => s.isLayout);
  const helpers = screens.filter(s => s.isNonRouteHelper && !s.isLayout);

  const allRepoFiles = walkFiles(REPO_ROOT);
  const navCalls = parseNavigationCalls(allRepoFiles);

  const callerMap = {}; // routePath -> [{targetRaw, callerFile, line, kind}]
  for (const screen of realScreens) {
    callerMap[screen.routePath] = navCalls.filter(c => matchesRoute(screen.routePath, c.targetRaw));
  }

  // Calls that don't match any known route (dynamic/unresolvable targets)
  const matchedTargets = new Set();
  for (const list of Object.values(callerMap)) for (const c of list) matchedTargets.add(`${c.callerFile}:${c.line}`);
  const unmatchedCalls = navCalls.filter(c => !matchedTargets.has(`${c.callerFile}:${c.line}`));

  for (const screen of realScreens) {
    screen.callers = callerMap[screen.routePath] || [];
    screen.params = parseScreenParams(screen);
  }

  const result = {
    mode: 'expo-router',
    generatedAt: new Date().toISOString(),
    scopes: roots.map(r => r.scope),
    screens: realScreens,
    layouts,
    helpers,
    unmatchedCalls,
  };

  try {
    if (!fs.existsSync(path.dirname(ROUTE_CACHE))) fs.mkdirSync(path.dirname(ROUTE_CACHE), { recursive: true });
    fs.writeFileSync(ROUTE_CACHE, JSON.stringify(result, null, 2), 'utf8');
  } catch {}

  return result;
}

function loadOrBuild() {
  if (fs.existsSync(ROUTE_CACHE)) {
    const cacheStat = fs.statSync(ROUTE_CACHE);
    const roots = discoverAppRoots();
    const entryFile = roots.length === 0 ? detect.discoverReactNavigationEntry(REPO_ROOT) : null;
    const anyNewer = roots.length > 0
      ? roots.some(({ dir }) => walkFiles(dir).some(f => fs.statSync(f).mtimeMs > cacheStat.mtimeMs))
      : (entryFile ? fs.statSync(entryFile).mtimeMs > cacheStat.mtimeMs : true);
    if (!anyNewer) {
      try { return JSON.parse(fs.readFileSync(ROUTE_CACHE, 'utf8')); } catch {}
    }
  }
  return buildRouteMap();
}

function findScreen(data, name) {
  const norm = name.toLowerCase().replace(/^\//, '');
  return data.screens.find(s => s.routePath.toLowerCase().replace(/^\//, '') === norm)
    || data.screens.find(s => s.groupPath.toLowerCase().replace(/^\//, '') === norm)
    || data.screens.find(s => s.file.toLowerCase().endsWith(norm))
    || data.screens.find(s => path.basename(s.file).toLowerCase().includes(norm));
}

// ─── Output ───────────────────────────────────────────────────────────────────
function printMap(data) {
  console.log('\n\x1b[1m EXPO ROUTER ROUTE MAP\x1b[0m\n');
  for (const scope of data.scopes) {
    const scopedScreens = data.screens.filter(s => s.scope === scope);
    console.log(`\x1b[1m[${scope}]\x1b[0m  (${scopedScreens.length} routes)`);
    console.log('─'.repeat(72));
    for (const s of scopedScreens) {
      const dyn = s.isDynamic ? `  \x1b[36m[${s.dynamicParams.map(p => (p.catchAll ? '...' : '') + p.name).join(', ')}]\x1b[0m` : '';
      const callerCount = s.callers ? s.callers.length : 0;
      console.log(`  \x1b[1m${s.routePath.padEnd(34)}\x1b[0m  ${s.file}${dyn}`);
      if (callerCount > 0) console.log(`    \x1b[90m↳ called from ${callerCount} place(s)\x1b[0m`);
    }
    console.log('');
  }
  if (data.unmatchedCalls && data.unmatchedCalls.length > 0) {
    console.log(`\x1b[90m(${data.unmatchedCalls.length} navigate call(s) could not be matched to a known route — they may be fully dynamic targets)\x1b[0m\n`);
  }
  console.log(`  Total: ${data.screens.length} routes, ${data.layouts.length} layouts, ${(data.helpers || []).length} co-located helper module(s) (not counted as routes)\n`);
}

function printScreen(data, name) {
  const screen = findScreen(data, name);
  if (!screen) {
    console.log(`\x1b[31mRoute not found: "${name}"\x1b[0m`);
    console.log(`Available routes: ${data.screens.map(s => s.routePath).join(', ')}`);
    return;
  }
  console.log(`\n\x1b[1m${screen.routePath}\x1b[0m  (${screen.scope})`);
  console.log('─'.repeat(60));
  console.log(`  File:         ${screen.file}`);
  console.log(`  Group path:   ${screen.groupPath}`);
  console.log(`  Dynamic:      ${screen.isDynamic ? screen.dynamicParams.map(p => (p.catchAll ? '...' : '') + p.name).join(', ') : 'no'}`);
  console.log(`  Params:       ${screen.params && screen.params.length ? '\x1b[36m' + screen.params.join(', ') + '\x1b[0m' : '(none)'}`);

  if (screen.callers && screen.callers.length > 0) {
    console.log(`\n  Opened from? (${screen.callers.length} call(s)):`);
    for (const c of screen.callers) {
      console.log(`    \x1b[32m${c.callerFile}:${c.line}\x1b[0m  \x1b[90m${c.kind}("${c.targetRaw}")\x1b[0m`);
    }
  } else {
    console.log(`\n  Opened from: \x1b[90mno router.push/replace/navigate() or <Link> call detected\x1b[0m`);
  }
  console.log('');
}

function printCallers(data, name) {
  const screen = findScreen(data, name);
  const routePath = screen ? screen.routePath : name;
  const callers = screen ? screen.callers : data.screens.find(s => s.routePath === name)?.callers || [];
  if (!callers || callers.length === 0) {
    console.log(`\x1b[33mNo navigate call found for "${routePath}".\x1b[0m`);
  } else {
    console.log(`\n\x1b[1mCalls that navigate to "${routePath}" (${callers.length}):\x1b[0m\n`);
    for (const c of callers) {
      console.log(`  \x1b[32m${c.callerFile}:${c.line}\x1b[0m  \x1b[90m${c.kind}("${c.targetRaw}")\x1b[0m`);
    }
  }
  console.log('');
}

function printParams(data, name) {
  const screen = findScreen(data, name);
  if (!screen) { console.log(`\x1b[31mRoute not found: "${name}"\x1b[0m`); return; }
  if (!screen.params || screen.params.length === 0) {
    console.log(`\x1b[90mNo param usage detected for "${screen.routePath}".\x1b[0m`);
  } else {
    console.log(`\n\x1b[1mExpected params for "${screen.routePath}":\x1b[0m  \x1b[36m${screen.params.join(', ')}\x1b[0m\n`);
  }
}

function printTree(data) {
  console.log('\n\x1b[1mExpo Router — File Tree\x1b[0m');
  for (const scope of data.scopes) {
    console.log(`\n  \x1b[1m[${scope}]\x1b[0m`);
    const scopedAll = [...data.screens.filter(s => s.scope === scope), ...data.layouts.filter(l => l.scope === scope)];
    const byDepth = scopedAll.sort((a, b) => a.segments.length - b.segments.length || a.groupPath.localeCompare(b.groupPath));
    for (const node of byDepth) {
      const indent = '  '.repeat(node.segments.length);
      const label = node.isLayout ? `\x1b[90m_layout\x1b[0m (${node.segments.slice(0, -1).join('/') || '/'})`
        : node.isNotFound ? `\x1b[90m${node.segments[node.segments.length - 1]}\x1b[0m`
        : `${node.routePath}${node.isDynamic ? '  \x1b[36m[' + node.dynamicParams.map(p => p.name).join(', ') + ']\x1b[0m' : ''}`;
      console.log(`  ${indent}└── ${label}`);
    }
  }
  console.log('');
}

// ─── CLI Entry Point ─────────────────────────────────────────────────────────

if (require.main === module) {
  const args = process.argv.slice(2);
  const command = args[0] || 'map';

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`
🗺 route-navigator.js — Expo Router Route Map

Usage:
  node .agents/repo-intelligence-layer/scripts/route-navigator.js [command] [route]

Commands:
  tree             File-based route tree (every app/ root)
  map              List of all routes with a callers summary (default)
  screen <route>   A single route's detailed identity (file, dynamic params, callers)
  callers <route>  Shows every router.push/replace/navigate or <Link> call that leads to this route
  params <route>   List this route's expected params
  help, -h         Show this help text
`);
    process.exit(0);
  }

  const data = loadOrBuild();

  if (command === 'screen') {
    const name = args.slice(1).join(' ');
    if (!name) { console.error('Usage: node scripts/route-navigator.js screen <route>'); process.exit(1); }
    printScreen(data, name);
  } else if (command === 'callers') {
    const name = args.slice(1).join(' ');
    if (!name) { console.error('Usage: node scripts/route-navigator.js callers <route>'); process.exit(1); }
    printCallers(data, name);
  } else if (command === 'params') {
    const name = args.slice(1).join(' ');
    if (!name) { console.error('Usage: node scripts/route-navigator.js params <route>'); process.exit(1); }
    printParams(data, name);
  } else if (command === 'tree') {
    printTree(data);
  } else {
    printMap(data);
  }
}

module.exports = { buildRouteMap, loadOrBuild, parseScreenParams };
