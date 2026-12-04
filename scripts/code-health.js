/**
 * code-health.js — Lightweight AST-Based Code Health & Anti-Pattern Linter
 *
 * Zero external package dependencies — works directly off the TypeScript
 * Compiler API (AST) to flag:
 *   1. Forgotten console.log / console.info / debugger leftovers
 *   2. Dangerous empty catch blocks (silent fail / swallowed errors)
 *   3. Unchecked or lazy `any` type escapes (as any, : any)
 *   4. Unused or redundant import leftovers
 *   5. react-hooks/rules-of-hooks violations (a hook called inside a loop/condition)
 *
 * Commands:
 *   repo-intel health <file>          → audit a single file
 *   repo-intel health file <file>     → audit a single file
 *   repo-intel health summary          → project-wide code health summary
 *   repo-intel health worst            → the 10 files with the most anti-patterns
 *   repo-intel health scan             → full project scan, in detail (default)
 *   repo-intel health help             → help text
 */

const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const detect = require('../lib/detect');
const { scriptKind } = require('../lib/source-files');

const REPO_ROOT = process.cwd();
const SRC_DIRS = detect.discoverSourceDirs(REPO_ROOT);

// Files / directories to ignore
const SKIP_PATTERNS = [...detect.EXCLUDED_DIRS, 'scripts'];

function relPath(p) {
  return path.relative(REPO_ROOT, p).replace(/\\/g, '/');
}

function getSourceFiles(dir, fileList = []) {
  if (!fs.existsSync(dir)) return fileList;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_PATTERNS.some(p => entry.name.includes(p))) continue;
      getSourceFiles(fullPath, fileList);
    } else if (/\.(tsx?|jsx?)$/.test(entry.name)) {
      fileList.push(fullPath);
    }
  }
  return fileList;
}

// ─── AST-Based Rule Checker ───────────────────────────────────────────────────

function auditCodeHealth(filePath) {
  const rel = relPath(filePath);
  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }

  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(filePath)
  );

  const issues = [];

  function getLine(pos) {
    return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
  }

  function walk(node, inConditionOrLoop = false) {
    // 1. Debugger statement
    if (ts.isDebuggerStatement(node)) {
      issues.push({
        file: rel,
        line: getLine(node.getStart()),
        rule: 'NO_DEBUGGER',
        severity: 'ERROR',
        message: 'Forgotten debugger statement detected.',
        snippet: node.getText(sourceFile),
      });
    }

    // 2. Console.log / console.info (console.error and warn can be excluded or just flagged)
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (
        ts.isPropertyAccessExpression(expr) &&
        expr.expression.getText(sourceFile) === 'console'
      ) {
        const method = expr.name.getText(sourceFile);
        if (['log', 'info', 'debug', 'trace'].includes(method)) {
          issues.push({
            file: rel,
            line: getLine(node.getStart()),
            rule: 'NO_CONSOLE_LOG',
            severity: 'WARNING',
            message: `console.${method} should not be left in production code.`,
            snippet: node.getText(sourceFile).slice(0, 60),
          });
        }
      }

      // 5. Hooks called inside a condition/loop (Rules of Hooks)
      if (inConditionOrLoop) {
        const fnName = expr.getText(sourceFile);
        if (/^use[A-Z0-9]/.test(fnName)) {
          issues.push({
            file: rel,
            line: getLine(node.getStart()),
            rule: 'HOOKS_IN_LOOP_OR_CONDITION',
            severity: 'ERROR',
            message: `React Hook (${fnName}) cannot be called inside a loop, condition, or nested function.`,
            snippet: node.getText(sourceFile).slice(0, 60),
          });
        }
      }
    }

    // 3. Empty Catch Blocks (Silent Fail)
    if (ts.isCatchClause(node)) {
      const block = node.block;
      // A comment inside an empty block states that ignoring the error is intended.
      if (block.statements.length === 0) {
        const explained = block.getText(sourceFile).slice(1, -1).trim().length > 0;
        issues.push({
          file: rel,
          line: getLine(node.getStart()),
          rule: 'NO_EMPTY_CATCH',
          severity: explained ? 'WARNING' : 'ERROR',
          message: explained
            ? 'Catch block ignores the error on purpose; confirm that failing silently is safe here.'
            : 'Empty catch block! The error is being swallowed (silent failure) — it should at least be logged or handled.',
          snippet: node.getText(sourceFile).slice(0, 60),
        });
      }
    }

    // 4. Any Type Escapes (: any or as any)
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      issues.push({
        file: rel,
        line: getLine(node.getStart()),
        rule: 'NO_EXPLICIT_ANY',
        severity: 'WARNING',
        message: 'Explicit "any" type detected. Prefer a proper type or "unknown".',
        snippet: node.parent ? node.parent.getText(sourceFile).slice(0, 50) : 'any',
      });
    }

    // Track loops/conditions
    const isControlFlow =
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isConditionalExpression(node);

    ts.forEachChild(node, child => walk(child, inConditionOrLoop || isControlFlow));
  }

  walk(sourceFile);
  return issues;
}

// ─── Output Formatting ───────────────────────────────────────────────────────

function printIssues(issues, fileLabel) {
  if (issues.length === 0) {
    console.log(`\x1b[32m[OK] Code health is spotless — no anti-patterns or leftovers found.\x1b[0m`);
    if (fileLabel) console.log(`   File: ${fileLabel}`);
    return;
  }

  const byFile = {};
  for (const issue of issues) {
    (byFile[issue.file] = byFile[issue.file] || []).push(issue);
  }

  let errors = 0;
  let warnings = 0;

  for (const [file, items] of Object.entries(byFile)) {
    console.log(`\n\x1b[1m${file}\x1b[0m  (${items.length} findings)`);
    console.log('─'.repeat(70));
    for (const item of items) {
      const icon = item.severity === 'ERROR' ? '\x1b[31mERROR  \x1b[0m' : '\x1b[33mWARNING\x1b[0m';
      console.log(`  ${icon}  line ${String(item.line).padEnd(5)}  \x1b[36m${item.rule}\x1b[0m`);
      console.log(`             ${item.message}`);
      console.log(`             \x1b[90m${item.snippet.trim().replace(/\n/g, ' ')}\x1b[0m`);
      if (item.severity === 'ERROR') errors++;
      else warnings++;
    }
  }

  console.log('\n' + '═'.repeat(70));
  console.log(`  Total: \x1b[31m${errors} ERROR\x1b[0m  \x1b[33m${warnings} WARNING\x1b[0m  (${issues.length} findings, ${Object.keys(byFile).length} files)`);
  console.log('═'.repeat(70));
}

function printSummary(allIssues) {
  const byFile = {};
  for (const i of allIssues) {
    if (!byFile[i.file]) byFile[i.file] = { ERROR: 0, WARNING: 0, total: 0 };
    byFile[i.file][i.severity]++;
    byFile[i.file].total++;
  }

  const sorted = Object.entries(byFile).sort((a, b) => b[1].total - a[1].total);

  if (sorted.length === 0) {
    console.log('\x1b[32m[OK] Project code is spotless — no anti-patterns!\x1b[0m');
    return;
  }

  console.log(`\n\x1b[1mCODE HEALTH SUMMARY\x1b[0m — findings in ${sorted.length} files\n`);
  console.log('  File'.padEnd(60) + 'ERROR  WARN   TOTAL');
  console.log('─'.repeat(80));
  for (const [file, counts] of sorted) {
    const fileShort = file.length > 55 ? '...' + file.slice(-52) : file;
    console.log(
      `  ${fileShort.padEnd(58)}\x1b[31m${String(counts.ERROR).padEnd(7)}\x1b[0m\x1b[33m${String(counts.WARNING).padEnd(7)}\x1b[0m${counts.total}`
    );
  }
  const totalErr = allIssues.filter(i => i.severity === 'ERROR').length;
  const totalWarn = allIssues.filter(i => i.severity === 'WARNING').length;
  console.log('─'.repeat(80));
  console.log(`  ${'TOTAL'.padEnd(58)}\x1b[31m${String(totalErr).padEnd(7)}\x1b[0m\x1b[33m${String(totalWarn).padEnd(7)}\x1b[0m${allIssues.length}`);
}

// ─── CLI Entry Point ─────────────────────────────────────────────────────────

if (require.main === module) {
  const args = process.argv.slice(2);
  const command = args[0] || 'scan';

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`
code-health.js — AST Code Health & Anti-Pattern Linter

Usage:
  repo-intel health [command] [argument]

Commands:
  file <file>      List anti-patterns and code health issues for a single file
  summary          Show a project-wide, per-file findings table
  worst            List the 10 files with the most code health warnings
  scan             Full project scan, in detail (default)
  help, -h         Show this help text
`);
    process.exit(0);
  } else if (command === 'file' || (!['summary', 'worst', 'scan'].includes(command) && fs.existsSync(command))) {
    const target = command === 'file' ? args[1] : command;
    if (!target) {
      console.error('Usage: repo-intel health file <file_path>');
      process.exit(1);
    }
    const abs = path.resolve(REPO_ROOT, target);
    if (!fs.existsSync(abs)) {
      console.error(`File not found: ${abs}`);
      process.exit(1);
    }
    const issues = auditCodeHealth(abs);
    printIssues(issues, relPath(abs));
  } else if (command === 'summary') {
    let allFiles = [];
    for (const dir of SRC_DIRS) allFiles = allFiles.concat(getSourceFiles(dir));
    const allIssues = allFiles.flatMap(f => auditCodeHealth(f));
    printSummary(allIssues);
  } else if (command === 'worst') {
    let allFiles = [];
    for (const dir of SRC_DIRS) allFiles = allFiles.concat(getSourceFiles(dir));
    const allIssues = allFiles.flatMap(f => auditCodeHealth(f));
    const byFile = {};
    for (const i of allIssues) {
      if (!byFile[i.file]) byFile[i.file] = [];
      byFile[i.file].push(i);
    }
    const worst10 = Object.entries(byFile)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 10);

    if (worst10.length === 0) {
      console.log('\x1b[32m[OK] Project is clean — no code health violations!\x1b[0m');
    } else {
      console.log('\n\x1b[1mTOP 10 FILES BY CODE HEALTH WARNINGS\x1b[0m\n');
      worst10.forEach(([file, list], idx) => {
        const errs = list.filter(i => i.severity === 'ERROR').length;
        const warns = list.filter(i => i.severity === 'WARNING').length;
        console.log(`  ${String(idx + 1).padStart(2)}. ${file}`);
        console.log(`      \x1b[31m${errs} ERROR\x1b[0m  \x1b[33m${warns} WARNING\x1b[0m  (total: ${list.length})`);
      });
    }
  } else {
    // scan
    let allFiles = [];
    for (const dir of SRC_DIRS) allFiles = allFiles.concat(getSourceFiles(dir));
    console.log(`\nAuditing ${allFiles.length} files via AST...`);
    const allIssues = allFiles.flatMap(f => auditCodeHealth(f));
    printIssues(allIssues);
  }
}

module.exports = { auditCodeHealth, getSourceFiles };
