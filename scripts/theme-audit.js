/**
 * theme-audit.js — Design Token & Theme Enforcer
 *
 * Scans the project's .ts/.tsx files to detect theme violations:
 *   - Hardcoded Tailwind color classes (text-purple-500, bg-emerald-400, etc.)
 *   - Hardcoded hex color strings (#a855f7, #10b981, etc.) inside a StyleSheet
 *   - rgba/rgb values that should be a token but are hardcoded instead
 *
 * Commands:
 *   repo-intel theme              → full project scan (full report)
 *   repo-intel theme scan         → full project scan (full report)
 *   repo-intel theme file <path>  → audit a single file
 *   repo-intel theme summary      → summary only (per-file count)
 *   repo-intel theme worst        → the 10 files with the most violations
 */

const fs = require('fs');
const path = require('path');
const detect = require('../lib/detect');

const REPO_ROOT = process.cwd();
// Instead of a fixed directory list: the target project's actual structure is
// auto-discovered (zero-config — it can differ across React Native/Expo/TS projects).
const SRC_DIRS = detect.discoverSourceDirs(REPO_ROOT);

// ─── Violation Rules ──────────────────────────────────────────────────────────

// 1) Hardcoded Tailwind color classes (relevant for CMS/Web code)
//    Rule: use var(--theme-accent)-based custom classes instead. Applied only to
//    packages that define or use "--theme-*" variables.
const TAILWIND_COLOR_PATTERN = /\b(text|bg|border|ring|fill|stroke|shadow|from|to|via|outline|decoration|caret|divide|placeholder|accent)-(purple|violet|fuchsia|pink|rose|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|slate|gray|zinc|neutral|stone)\s*-\s*(50|100|200|300|400|500|600|700|800|900|950)\b/g;

// 2) Hardcoded hex color strings (both platforms)
//    White (#fff, #ffffff), black (#000, #000000), and fully transparent are allowed.
const HEX_COLOR_PATTERN = /#([0-9a-fA-F]{3,8})\b/g;
const ALLOWED_HEX = new Set([
  '#fff', '#ffffff', '#FFF', '#FFFFFF',
  '#000', '#000000', '#000000',
  '#transparent',
]);
// Hex values inside theme-definition files (where tokens are defined) don't count as violations
const THEME_DEFINITION_FILES = [
  'src/theme/theme.ts',
  'src/theme/ThemeProvider.tsx',
  'cms/src/lib/theme.ts',
];

// 3) Hardcoded rgba/rgb color values (backgrounds, glows, etc.)
const RGB_COLOR_PATTERN = /\brgba?\s*\(\s*[\d.,\s]+\)/g;

// ─── Helper Functions ─────────────────────────────────────────────────────────

function getSourceFiles(dir, fileList = []) {
  if (!fs.existsSync(dir)) return fileList;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (detect.EXCLUDED_DIRS.has(entry.name)) continue;
      getSourceFiles(fullPath, fileList);
    } else if (/\.(tsx?|jsx?)$/.test(entry.name)) {
      fileList.push(fullPath);
    }
  }
  return fileList;
}

function relPath(absPath) {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, '/');
}

function isThemeDefinitionFile(absPath) {
  const rel = relPath(absPath);
  return THEME_DEFINITION_FILES.some(f => rel === f || rel.endsWith(f));
}

// ─── Theme Variable Detection ────────────────────────────────────────────────

const STYLE_SOURCE_RE = /\.(css|scss|sass|less|html|tsx?|[mc]?jsx?)$/;
const THEME_VARIABLE_RE = /--theme-[a-zA-Z]/;
const themeVariableCache = new Map(); // package directory -> boolean

const hasPackageJson = (dir) => fs.existsSync(path.join(dir, 'package.json'));

// The nearest folder with a package.json, no higher than the project root.
function packageDirOf(absPath) {
  let dir = path.dirname(absPath);
  while (dir.startsWith(REPO_ROOT + path.sep) && !hasPackageJson(dir)) dir = path.dirname(dir);
  return dir.startsWith(REPO_ROOT) ? dir : REPO_ROOT;
}

function mentionsThemeVariable(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Nested packages are judged on their own.
      return !detect.EXCLUDED_DIRS.has(entry.name) && !hasPackageJson(full) && mentionsThemeVariable(full);
    }
    return STYLE_SOURCE_RE.test(entry.name) && THEME_VARIABLE_RE.test(fs.readFileSync(full, 'utf8'));
  });
}

function usesThemeVariables(absPath) {
  const dir = packageDirOf(absPath);
  if (!themeVariableCache.has(dir)) themeVariableCache.set(dir, mentionsThemeVariable(dir));
  return themeVariableCache.get(dir);
}

function auditFile(absPath) {
  const rel = relPath(absPath);
  const content = fs.readFileSync(absPath, 'utf8');
  const lines = content.split('\n');
  const violations = [];

  const isThemeDef = isThemeDefinitionFile(absPath);

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;

    // Skip comment lines
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;

    // ── Rule 1: Hardcoded Tailwind color classes ──
    let twMatches = [...line.matchAll(TAILWIND_COLOR_PATTERN)];
    if (twMatches.length && !usesThemeVariables(absPath)) twMatches = [];
    for (const m of twMatches) {
      violations.push({
        file: rel,
        line: lineNo,
        rule: 'TAILWIND_HARDCODED_COLOR',
        severity: 'ERROR',
        match: m[0].trim(),
        lineContent: trimmed,
        fix: `use var(--theme-accent) or var(--theme-accent-bg) instead`,
      });
    }

    // ── Rule 2: Hardcoded hex color strings ──
    if (!isThemeDef) {
      const hexMatches = [...line.matchAll(HEX_COLOR_PATTERN)];
      for (const m of hexMatches) {
        const hex = m[0].toLowerCase();
        if (ALLOWED_HEX.has(hex) || ALLOWED_HEX.has(m[0])) continue;
        // Only flag matches that occur in a style context (StyleSheet, style=, color:, backgroundColor:)
        const isStyleContext = /style|color|Color|background|Background|tint|Tint|fill|stroke|shadow|Shadow|gradient|Gradient|border|Border/.test(line);
        if (!isStyleContext) continue;
        violations.push({
          file: rel,
          line: lineNo,
          rule: 'HARDCODED_HEX_COLOR',
          severity: 'WARNING',
          match: m[0],
          lineContent: trimmed,
          fix: `use theme.colors.accent / theme.colors.text or a CSS token instead`,
        });
      }
    }

    // ── Rule 3: Hardcoded rgba/rgb values (style context) ──
    if (!isThemeDef) {
      const rgbMatches = [...line.matchAll(RGB_COLOR_PATTERN)];
      for (const m of rgbMatches) {
        const isStyleContext = /style|color|Color|background|Background|tint|fill|shadow|Shadow|gradient|Gradient|border|Border/.test(line);
        if (!isStyleContext) continue;
        violations.push({
          file: rel,
          line: lineNo,
          rule: 'HARDCODED_RGB_COLOR',
          severity: 'WARNING',
          match: m[0],
          lineContent: trimmed,
          fix: `use theme.colors.* or var(--theme-accent-glow) / var(--theme-accent-bg) instead`,
        });
      }
    }
  });

  return violations;
}

// ─── Output Formatting ───────────────────────────────────────────────────────

const SEVERITY_ICON = { ERROR: '\x1b[31mERROR\x1b[0m', WARNING: '\x1b[33mWARN \x1b[0m' };
const RULE_LABEL = {
  TAILWIND_HARDCODED_COLOR: 'Hardcoded Tailwind Color',
  HARDCODED_HEX_COLOR: 'Hardcoded Hex Color',
  HARDCODED_RGB_COLOR: 'Hardcoded RGB/RGBA',
};

function printViolations(violations, fileLabel) {
  if (violations.length === 0) {
    console.log(`\x1b[32m[OK] Clean — no theme violations found.\x1b[0m`);
    if (fileLabel) console.log(`   File: ${fileLabel}`);
    return;
  }

  const byFile = {};
  for (const v of violations) {
    (byFile[v.file] = byFile[v.file] || []).push(v);
  }

  let errorCount = 0, warnCount = 0;

  for (const [file, viols] of Object.entries(byFile)) {
    console.log(`\n\x1b[1m${file}\x1b[0m  (${viols.length} violations)`);
    console.log('─'.repeat(60));
    for (const v of viols) {
      console.log(`  ${SEVERITY_ICON[v.severity]}  line ${String(v.line).padEnd(5)}  \x1b[36m${RULE_LABEL[v.rule]}\x1b[0m`);
      console.log(`             \x1b[90m${v.lineContent.slice(0, 90)}\x1b[0m`);
      console.log(`             Match: \x1b[33m${v.match}\x1b[0m`);
      console.log(`             Fix: ${v.fix}`);
      if (v.severity === 'ERROR') errorCount++;
      else warnCount++;
    }
  }

  console.log('\n' + '═'.repeat(60));
  console.log(`  Total: \x1b[31m${errorCount} ERROR\x1b[0m  \x1b[33m${warnCount} WARNING\x1b[0m  (${violations.length} violations, ${Object.keys(byFile).length} files)`);
  console.log('═'.repeat(60));
}

function printSummary(allViolations) {
  const byFile = {};
  for (const v of allViolations) {
    if (!byFile[v.file]) byFile[v.file] = { ERROR: 0, WARNING: 0, total: 0 };
    byFile[v.file][v.severity]++;
    byFile[v.file].total++;
  }

  const sorted = Object.entries(byFile).sort((a, b) => b[1].total - a[1].total);

  if (sorted.length === 0) {
    console.log('\x1b[32m[OK] Project is clean — no theme violations!\x1b[0m');
    return;
  }

  console.log(`\n\x1b[1mTHEME AUDIT SUMMARY\x1b[0m — violations in ${sorted.length} files\n`);
  console.log('  File'.padEnd(60) + 'ERROR  WARN   TOTAL');
  console.log('─'.repeat(80));
  for (const [file, counts] of sorted) {
    const fileShort = file.length > 55 ? '...' + file.slice(-52) : file;
    console.log(
      `  ${fileShort.padEnd(58)}\x1b[31m${String(counts.ERROR).padEnd(7)}\x1b[0m\x1b[33m${String(counts.WARNING).padEnd(7)}\x1b[0m${counts.total}`
    );
  }
  const totalErr = allViolations.filter(v => v.severity === 'ERROR').length;
  const totalWarn = allViolations.filter(v => v.severity === 'WARNING').length;
  console.log('─'.repeat(80));
  console.log(`  ${'TOTAL'.padEnd(58)}\x1b[31m${String(totalErr).padEnd(7)}\x1b[0m\x1b[33m${String(totalWarn).padEnd(7)}\x1b[0m${allViolations.length}`);
}

// ─── CLI Entry Point ─────────────────────────────────────────────────────────

if (require.main === module) {
  const args = process.argv.slice(2);
  const command = args[0] || 'scan';

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`
theme-audit.js — Theme Token & Hardcoded Color Auditor

Usage:
  repo-intel theme [command] [argument]

Commands:
  summary          Project-wide, per-file violation summary table
  worst            The 10 files with the most theme violations
  file <file>      Audit a single file in detail (line numbers and suggested fixes)
  scan             Full project scan, in detail (default)
  help, -h         Show this help text
`);
    process.exit(0);
  } else if (command === 'file') {
    const targetRel = args[1];
    if (!targetRel) {
      console.error('Usage: repo-intel theme file <file_path>');
      process.exit(1);
    }
    const absPath = path.resolve(REPO_ROOT, targetRel);
    if (!fs.existsSync(absPath)) {
      console.error(`File not found: ${absPath}`);
      process.exit(1);
    }
    const violations = auditFile(absPath);
    printViolations(violations, targetRel);

  } else if (command === 'summary') {
    let allFiles = [];
    for (const dir of SRC_DIRS) allFiles = allFiles.concat(getSourceFiles(dir));
    const allViolations = allFiles.flatMap(f => auditFile(f));
    printSummary(allViolations);

  } else if (command === 'worst') {
    let allFiles = [];
    for (const dir of SRC_DIRS) allFiles = allFiles.concat(getSourceFiles(dir));
    const allViolations = allFiles.flatMap(f => auditFile(f));
    const byFile = {};
    for (const v of allViolations) {
      if (!byFile[v.file]) byFile[v.file] = [];
      byFile[v.file].push(v);
    }
    const worst10 = Object.entries(byFile)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 10);

    if (worst10.length === 0) {
      console.log('\x1b[32m[OK] Project is clean — no theme violations!\x1b[0m');
    } else {
      console.log('\n\x1b[1mTOP 10 FILES BY VIOLATIONS\x1b[0m\n');
      worst10.forEach(([file, viols], i) => {
        const errors = viols.filter(v => v.severity === 'ERROR').length;
        const warns = viols.filter(v => v.severity === 'WARNING').length;
        console.log(`  ${String(i + 1).padStart(2)}. ${file}`);
        console.log(`      \x1b[31m${errors} ERROR\x1b[0m  \x1b[33m${warns} WARNING\x1b[0m  (total: ${viols.length})`);
      });
    }

  } else {
    // scan (default)
    let allFiles = [];
    for (const dir of SRC_DIRS) allFiles = allFiles.concat(getSourceFiles(dir));
    console.log(`\nScanning ${allFiles.length} files...`);
    const allViolations = allFiles.flatMap(f => auditFile(f));
    printViolations(allViolations);
  }
}

module.exports = { auditFile, getSourceFiles };
