// lib/navigation.js — navigation calls in a source file, read from the AST, and
// the Expo Router rules for matching their targets to screens.

const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const METHODS = new Set(['push', 'replace', 'navigate']);
const LINK_TAGS = new Set(['Link', 'Redirect']);
// Packages built on another router never navigate to Expo Router screens.
const FOREIGN_ROUTERS = ['react-router', 'react-router-dom', 'next', 'vue-router'];

const isGroup = (segment) => /^\(.+\)$/.test(segment);

// Every target a navigation argument can evaluate to, as far as it is static.
// Interpolations in template strings are kept as "${...}".
function targetsOf(node) {
  if (!node) return [];
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [{ target: node.text }];
  if (ts.isTemplateExpression(node)) {
    const target = node.head.text + node.templateSpans.map((span) => '${}' + span.literal.text).join('');
    return [{ target, template: true }];
  }
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)
    || ts.isSatisfiesExpression?.(node) || ts.isJsxExpression(node)) return targetsOf(node.expression);
  if (ts.isConditionalExpression(node)) return [...targetsOf(node.whenTrue), ...targetsOf(node.whenFalse)];
  if (ts.isObjectLiteralExpression(node)) {
    const pathname = node.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'pathname');
    return targetsOf(pathname?.initializer);
  }
  return [];
}

// "router.push" for router.push(...), this.router?.push(...), navigation.navigate(...).
function navigationMethod(callee) {
  if (!ts.isPropertyAccessExpression(callee) || !METHODS.has(callee.name.text)) return null;
  const owner = callee.expression;
  const name = ts.isIdentifier(owner) ? owner.text : ts.isPropertyAccessExpression(owner) ? owner.name.text : '';
  if (/router$/i.test(name)) return 'router.' + callee.name.text;
  if (name === 'navigation') return 'navigation.' + callee.name.text;
  return null;
}

/** @returns {{targetRaw: string, line: number, kind: string}[]} */
function findNavigationCalls(filePath, content) {
  if (!/push|replace|navigate|href/.test(content)) return [];
  const kind = filePath.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX;
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);
  const calls = [];
  const add = (node, label, targets) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    for (const { target, template } of targets) {
      calls.push({ targetRaw: target, line, kind: template ? label + ' (template)' : label });
    }
  };

  (function visit(node) {
    if (ts.isCallExpression(node)) {
      const method = navigationMethod(node.expression);
      if (method) add(node, method, targetsOf(node.arguments[0]));
    }
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && LINK_TAGS.has(node.tagName.getText(sourceFile))) {
      const href = node.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(sourceFile) === 'href');
      if (href) add(node, node.tagName.getText(sourceFile) + ' href', targetsOf(href.initializer));
    }
    ts.forEachChild(node, visit);
  })(sourceFile);

  return calls;
}

function matchesPath(screen, segments) {
  const pattern = screen.routePath.split('/').filter(Boolean);
  for (let i = 0; i < pattern.length; i++) {
    if (/^\[\.\.\..+\]$/.test(pattern[i])) return segments.length > i;
    if (i >= segments.length) return false;
    if (/^\[.+\]$/.test(pattern[i])) continue;
    if (pattern[i] !== segments[i]) return false;
  }
  return segments.length === pattern.length;
}

/**
 * The screens a target opens. "(group)" segments do not appear in URLs, but when
 * a target names them they select between screens that share a path. A static
 * screen wins over a dynamic one.
 */
function resolveTarget(screens, targetRaw) {
  if (!targetRaw.startsWith('/')) return [];
  const parts = targetRaw.split(/[?#]/)[0].split('/').filter(Boolean);
  const groups = parts.filter(isGroup);
  const segments = parts.filter((part) => !isGroup(part));
  if (segments[segments.length - 1] === 'index') segments.pop();

  const matches = screens.filter((screen) => groups.every((g) => screen.segments.includes(g)) && matchesPath(screen, segments));
  const fixed = matches.filter((screen) => !screen.isDynamic);
  return fixed.length ? fixed : matches;
}

function readPackage(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Decide which apps a calling file can navigate within: its own sub-app, the
 * root app, or none when it belongs to a package built on another router.
 * @returns {(relPath: string) => string[]}
 */
function createScopeResolver(root, scopes) {
  const cache = new Map();
  const usesForeignRouter = (dir) => {
    if (dir === '.' || dir === '') return false;
    if (!cache.has(dir)) {
      const pkg = readPackage(path.join(root, dir));
      const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
      cache.set(dir, pkg ? FOREIGN_ROUTERS.some((name) => deps[name]) : usesForeignRouter(path.posix.dirname(dir)));
    }
    return cache.get(dir);
  };
  return (rel) => {
    const top = rel.split('/')[0];
    if (top !== 'root' && scopes.includes(top)) return [top];
    if (usesForeignRouter(path.posix.dirname(rel))) return [];
    // Without a root app, shared code may be used by any of the sub-apps.
    return scopes.includes('root') ? ['root'] : scopes;
  };
}

module.exports = { findNavigationCalls, resolveTarget, createScopeResolver };
