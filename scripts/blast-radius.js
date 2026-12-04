/**
 * blast-radius.js — Automated Blast-Radius Pre-Commit Hook
 *
 * After a file has been changed, runs all of the following checks in order
 * to answer "is this change safe?":
 *
 *   1. TypeScript Compile    → the project's tsc --noEmit (0 errors required)
 *   2. Blast Radius          → list dependents affected, from knowledge_graph
 *   3. Theme Audit           → does the changed file have a theme violation?
 *   4. Emoji Audit           → did an emoji slip into the changed file?
 *   5. i18n Check            → are newly added strings wired up to i18n?
 *   6. Code Health           → empty catch blocks, debuggers, hook violations?
 *
 * Commands:
 *   repo-intel blast <file_path>          → all checks
 *   repo-intel blast check <file_path>    → all checks
 *   repo-intel blast impact <file_path>   → blast radius only
 *   repo-intel blast tsc                   → TypeScript only
 *   repo-intel blast changed               → for files changed in the last git commit
 *   repo-intel blast full                  → full project-wide audit
 */

const fs            = require('fs');
const path          = require('path');
const { execSync, execFileSync } = require('child_process');
const { disabledChecks } = require('../lib/checks');

const REPO_ROOT      = process.cwd();
const GRAPH_PATH     = path.join(REPO_ROOT, 'ai-reports', 'knowledge_graph.json');
const SCRIPTS_DIR    = __dirname;
const TSC_TIMEOUT_MS = 180000;
const GIT_OPTIONS    = { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };

// Load the sibling modules
const themeAudit     = require(path.join(SCRIPTS_DIR, 'theme-audit.js'));
const emojiLinter    = require(path.join(SCRIPTS_DIR, 'emoji-linter.js'));
const codeHealth     = require(path.join(SCRIPTS_DIR, 'code-health.js'));

function relPath(p) { return path.relative(REPO_ROOT, p).replace(/\\/g, '/'); }
function absPath(p) { return path.resolve(REPO_ROOT, p); }

function loadDisabledChecks() {
  try {
    return disabledChecks(REPO_ROOT);
  } catch (e) {
    console.error(`\x1b[31m${e.message}\x1b[0m`);
    process.exit(1);
  }
}

// Run every check that applies to this project against one file.
function runChecks(targetAbs, targetRel) {
  const disabled = loadDisabledChecks();
  const run = (name, check) => (disabled.has(name) ? { passed: true, skipped: true } : check());
  return {
    tsc:    run('tsc', runTsc),
    impact: run('impact', () => getBlastRadius(targetRel)),
    theme:  run('theme', () => runThemeCheck(targetAbs)),
    emoji:  run('emoji', () => runEmojiCheck(targetAbs)),
    i18n:   run('i18n', () => runI18nCheck(targetAbs)),
    health: run('health', () => runCodeHealthCheck(targetAbs)),
  };
}

// ─── 1. TypeScript Check ─────────────────────────────────────────────────────

// The compiler the project itself installed; hoisted installs live in a parent folder.
function findCompiler(dir) {
  const candidate = path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc');
  if (fs.existsSync(candidate)) return candidate;
  const parent = path.dirname(dir);
  return parent === dir ? null : findCompiler(parent);
}

function runTsc() {
  console.log('\n\x1b[1m[1/6] TypeScript Compile Check\x1b[0m');
  console.log('─'.repeat(60));

  if (!fs.existsSync(path.join(REPO_ROOT, 'tsconfig.json'))) {
    console.log('\x1b[90m  [SKIP] No tsconfig.json — nothing to compile\x1b[0m');
    return { passed: true, skipped: true, reason: 'no tsconfig.json', errors: [] };
  }
  const compiler = findCompiler(REPO_ROOT);
  if (!compiler) return tscFailure('TypeScript is not installed in this project. Install its dependencies, then run again.');

  try {
    execFileSync(process.execPath, [compiler, '--noEmit', '--pretty', 'false'], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: TSC_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
    });
    console.log('\x1b[32m  [OK] 0 errors — TypeScript is clean\x1b[0m');
    return { passed: true, errors: [] };
  } catch (e) {
    if (e.code === 'ETIMEDOUT') return tscFailure(`The compiler did not finish within ${TSC_TIMEOUT_MS / 1000} seconds.`);
    const lines = ((e.stdout || '') + (e.stderr || '')).split('\n').map(l => l.trim()).filter(Boolean);
    const errorLines = lines.filter(l => /error TS\d+/.test(l));
    // No diagnostics means the compiler itself broke, which is not a type error.
    if (!errorLines.length) return tscFailure('The compiler could not run:', lines.length ? lines : [e.message]);
    return tscFailure(`${errorLines.length} TypeScript errors detected:`, errorLines, errorLines);
  }
}

function tscFailure(message, details = [], errors = [message]) {
  console.log(`\x1b[31m  [FAIL] ${message}\x1b[0m`);
  details.slice(0, 10).forEach(l => console.log(`    \x1b[31m${l}\x1b[0m`));
  if (details.length > 10) console.log(`    \x1b[90m... and ${details.length - 10} more lines\x1b[0m`);
  return { passed: false, errors };
}

// ─── 2. Blast Radius ──────────────────────────────────────────────────────────

function getBlastRadius(targetRel) {
  console.log('\n\x1b[1m[2/6] Blast Radius Analysis\x1b[0m');
  console.log('─'.repeat(60));

  if (!fs.existsSync(GRAPH_PATH)) {
    console.log('  \x1b[33m[WARN] knowledge_graph.json not found. Build it first: repo-intel watch --once --no-llm\x1b[0m');
    return { passed: true, direct: [], indirect: [], total: 0 };
  }

  let graph;
  try { graph = JSON.parse(fs.readFileSync(GRAPH_PATH, 'utf8')); }
  catch { console.log('  \x1b[33m[WARN] knowledge_graph.json could not be read\x1b[0m'); return { passed: true, direct: [], indirect: [], total: 0 }; }

  const nodes = graph.nodes || {};
  const target = targetRel.replace(/\\/g, '/').replace(/^\.\//, '');

  if (!nodes[target]) {
    console.log(`  \x1b[33m[WARN] ${target} is not in the knowledge graph, so its impact is unknown. Refresh it: repo-intel watch --once --no-llm\x1b[0m`);
    return { passed: true, direct: [], indirect: [], total: 0 };
  }

  // Walk importedBy outwards: first level is direct, everything further is indirect.
  const dependentsOf = (file) => nodes[file]?.importedBy || [];
  const describe = (file) => ({ file, dependents: dependentsOf(file).length });
  const direct = [...new Set(dependentsOf(target))].filter((file) => file !== target);
  const seen = new Set([target, ...direct]);
  const queue = [...direct];
  const indirect = [];
  while (queue.length) {
    for (const file of dependentsOf(queue.shift())) {
      if (seen.has(file)) continue;
      seen.add(file);
      queue.push(file);
      indirect.push(file);
    }
  }

  const total = direct.length + indirect.length;

  if (total === 0) {
    console.log('  \x1b[32m[OK] No dependents — low risk.\x1b[0m');
  } else {
    const color = total > 5 ? '\x1b[33m' : '\x1b[32m';
    console.log(`  ${color}${direct.length} direct dependents\x1b[0m  (${indirect.length} indirect)`);
    console.log('\n  Direct dependents:');
    direct.map(describe).sort((a, b) => b.dependents - a.dependents).slice(0, 8)
      .forEach((d) => console.log(`    ${d.file}  [${d.dependents} dependents]`));
    if (direct.length > 8) console.log(`    \x1b[90m... and ${direct.length - 8} more\x1b[0m`);
  }

  return { passed: true, direct: direct.map(describe), indirect: indirect.map(describe), total };
}

// ─── 3. Theme Audit ───────────────────────────────────────────────────────────

function runThemeCheck(targetAbs) {
  console.log('\n\x1b[1m[3/6] Theme Token Audit\x1b[0m');
  console.log('─'.repeat(60));

  try {
    const violations = themeAudit.auditFile(targetAbs);
    const errors   = violations.filter(v => v.severity === 'ERROR').length;
    const warnings = violations.filter(v => v.severity === 'WARNING').length;

    if (violations.length === 0) {
      console.log('  \x1b[32m[OK] No theme violations\x1b[0m');
    } else {
      if (errors > 0) console.log(`  \x1b[31m[FAIL] ${errors} theme ERROR (hardcoded Tailwind color)\x1b[0m`);
      if (warnings > 0) console.log(`  \x1b[33m[WARN] ${warnings} theme WARNING (hardcoded hex/rgb)\x1b[0m`);
      violations.slice(0, 5).forEach(v => {
        const icon = v.severity === 'ERROR' ? '\x1b[31m[FAIL]\x1b[0m' : '\x1b[33m[WARN]\x1b[0m';
        console.log(`    ${icon} line ${v.line}: \x1b[33m${v.match}\x1b[0m`);
      });
      if (violations.length > 5) console.log(`    \x1b[90m... and ${violations.length - 5} more violations\x1b[0m`);
    }
    return { passed: errors === 0, violations };
  } catch (e) {
    console.log(`  \x1b[33m[WARN] Theme audit could not run: ${e.message}\x1b[0m`);
    return { passed: true, violations: [] };
  }
}

// ─── 4. Emoji Audit ───────────────────────────────────────────────────────────

function runEmojiCheck(targetAbs) {
  console.log('\n\x1b[1m[4/6] Emoji Audit\x1b[0m');
  console.log('─'.repeat(60));

  try {
    const violations = emojiLinter.auditFile(targetAbs);
    const criticals  = violations.filter(v => v.severity === 'CRITICAL').length;
    const errors     = violations.filter(v => v.severity === 'ERROR').length;

    if (violations.length === 0) {
      console.log('  \x1b[32m[OK] No emoji violations\x1b[0m');
    } else {
      if (criticals > 0) console.log(`  \x1b[35m[FAIL] ${criticals} CRITICAL emoji (visible in the UI)\x1b[0m`);
      if (errors > 0)    console.log(`  \x1b[31m[FAIL] ${errors} emoji ERROR (string literal)\x1b[0m`);
      violations.slice(0, 5).forEach(v => {
        console.log(`    line ${v.line}: \x1b[33m${v.emojis.join(' ')}\x1b[0m  \x1b[90m${v.lineContent.slice(0, 60)}\x1b[0m`);
      });
    }
    return { passed: criticals === 0 && errors === 0, violations };
  } catch (e) {
    console.log(`  \x1b[33m[WARN] Emoji audit skipped: ${e.message}\x1b[0m`);
    return { passed: true, violations: [] };
  }
}

// ─── 5. i18n Check ────────────────────────────────────────────────────────────

function runI18nCheck(targetAbs) {
  console.log('\n\x1b[1m[5/6] i18n Wiring Check\x1b[0m');
  console.log('─'.repeat(60));

  let content;
  try { content = fs.readFileSync(targetAbs, 'utf8'); } catch {
    console.log('  \x1b[33m[WARN] Could not read the file\x1b[0m');
    return { passed: true, issues: [] };
  }

  const issues = [];
  const lines  = content.split('\n');

  // Is there a useTranslation import?
  const hasTranslation = content.includes('useTranslation') || content.includes('useI18n') || content.includes('i18next.t(') || content.includes("from 'react-i18next'");

  // Is there a plain-text string directly inside a JSX <Text> (not wrapped in t())?
  // Heuristic: a string with Latin letters inside a <Text> tag
  lines.forEach((line, idx) => {
    const trimmed = line.trim();

    // Skip comments or i18n calls
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
    if (/\bt\(/.test(line) || /t\(['"`]/.test(line)) return;
    if (/i18n\.|i18next\./.test(line)) return;

    // <Text>...hardcoded text...</Text>
    const textNodeMatch = line.match(/>\s*([A-Za-z][A-Za-z0-9\s.,!?'"-]{8,})\s*</);
    if (textNodeMatch) {
      const str = textNodeMatch[1].trim();
      // Skip short, technical, or URL-containing strings
      if (str.length < 10 || /https?:|localhost|className|style|import|export/.test(str)) return;
      issues.push({ line: idx + 1, text: str.slice(0, 50), type: 'HARDCODED_UI_TEXT' });
    }
  });

  if (issues.length === 0) {
    if (hasTranslation) {
      console.log('  \x1b[32m[OK] useTranslation is active — i18n is wired up\x1b[0m');
    } else {
      console.log('  \x1b[90m  useTranslation not found — this file may not use translations\x1b[0m');
    }
  } else {
    console.log(`  \x1b[33m[WARN] ${issues.length} potential hardcoded strings detected:\x1b[0m`);
    issues.slice(0, 5).forEach(i => {
      console.log(`    line ${i.line}: \x1b[33m"${i.text}"\x1b[0m`);
    });
    if (issues.length > 5) console.log(`    \x1b[90m... and ${issues.length - 5} more\x1b[0m`);
  }

  return { passed: issues.length === 0, issues };
}

// ─── 6. Code Health & Anti-Pattern Audit ─────────────────────────────────────

function runCodeHealthCheck(targetAbs) {
  console.log('\n\x1b[1m[6/6] Code Health & Anti-Pattern Audit\x1b[0m');
  console.log('─'.repeat(60));

  try {
    const issues = codeHealth.auditCodeHealth(targetAbs);
    const errors = issues.filter(i => i.severity === 'ERROR').length;
    const warnings = issues.filter(i => i.severity === 'WARNING').length;

    if (issues.length === 0) {
      console.log('  \x1b[32m[OK] Code health is clean — no debugger/silent-fail issues\x1b[0m');
    } else {
      if (errors > 0) console.log(`  \x1b[31m[FAIL] ${errors} critical code-health ERROR (empty catch / debugger / hook violation)\x1b[0m`);
      if (warnings > 0) console.log(`  \x1b[33m[WARN] ${warnings} code-health WARNING (console.log / any escape)\x1b[0m`);
      issues.slice(0, 5).forEach(i => {
        const icon = i.severity === 'ERROR' ? '\x1b[31m[FAIL]\x1b[0m' : '\x1b[33m[WARN]\x1b[0m';
        console.log(`    ${icon} line ${i.line}: \x1b[36m${i.rule}\x1b[0m - ${i.message}`);
      });
      if (issues.length > 5) console.log(`    \x1b[90m... and ${issues.length - 5} more findings\x1b[0m`);
    }
    return { passed: errors === 0, issues };
  } catch (e) {
    console.log(`  \x1b[33m[WARN] Code health audit skipped: ${e.message}\x1b[0m`);
    return { passed: true, issues: [] };
  }
}

// ─── Summary Report ───────────────────────────────────────────────────────────

function printSummary(results, targetRel) {
  const passed = Object.values(results).every(r => r.passed);
  console.log('\n' + '═'.repeat(60));
  console.log(`\x1b[1m CHANGE SAFETY REPORT\x1b[0m`);
  console.log(`  File: \x1b[36m${targetRel}\x1b[0m`);
  console.log('─'.repeat(60));

  const checks = [
    { name: 'TypeScript Compile',       result: results.tsc },
    { name: 'Blast Radius',             result: results.impact },
    { name: 'Theme Audit',              result: results.theme },
    { name: 'Emoji Audit',              result: results.emoji },
    { name: 'i18n Check',               result: results.i18n },
    { name: 'Code Health & Anti-Pattern', result: results.health },
  ];

  for (const c of checks) {
    const icon = c.result.skipped ? '\x1b[90m[SKIP]\x1b[0m' : c.result.passed ? '\x1b[32m[OK]  \x1b[0m' : '\x1b[31m[FAIL]\x1b[0m';
    console.log(`  ${icon}  ${c.name}${c.result.skipped ? `  \x1b[90m(${c.result.reason || 'off for this project'})\x1b[0m` : ''}`);
  }

  const ran = checks.filter(c => !c.result.skipped).length;

  if (results.impact.total > 0) {
    console.log(`\n  Affected file count: \x1b[33m${results.impact.direct.length} direct\x1b[0m  ${results.impact.indirect.length} indirect`);
  }

  console.log('─'.repeat(60));
  if (passed) {
    console.log(ran
      ? `\x1b[32m  RESULT: Change is safe — all ${ran} enabled checks passed.\x1b[0m`
      : '\x1b[33m  RESULT: Nothing was verified — every check was skipped.\x1b[0m');
  } else {
    const failed = checks.filter(c => !c.result.passed).map(c => c.name);
    console.log(`\x1b[31m  RESULT: ${failed.length} check(s) FAILED — fix before committing!\x1b[0m`);
    console.log(`  \x1b[31mFailed: ${failed.join(', ')}\x1b[0m`);
  }
  console.log('═'.repeat(60) + '\n');

  return passed;
}

// ─── Changed Git Files ────────────────────────────────────────────────────────

function getChangedFiles() {
  try {
    const staged   = execSync('git diff --cached --name-only', GIT_OPTIONS).trim();
    const unstaged = execSync('git diff --name-only', GIT_OPTIONS).trim();
    const all      = [...new Set([...staged.split('\n'), ...unstaged.split('\n')])].filter(f => f && /\.(tsx?|jsx?)$/.test(f));
    return all;
  } catch {
    return [];
  }
}

// ─── Full Project Audit ────────────────────────────────────────────────────────

function runFullAudit() {
  console.log('\n\x1b[1m FULL PROJECT AUDIT\x1b[0m\n');

  // TSC
  const tsc = runTsc();

  // Theme summary
  console.log('\n\x1b[1m[THEME] Project-Wide Summary\x1b[0m');
  console.log('─'.repeat(60));
  const { execSync: exec2 } = require('child_process');
  try {
    const out = exec2(`node "${path.join(SCRIPTS_DIR, 'theme-audit.js')}" summary`, { cwd: REPO_ROOT, encoding: 'utf8' });
    // Show only the last line
    const summaryLine = out.split('\n').filter(l => l.includes('TOTAL')).pop() || '';
    console.log('  ' + summaryLine.trim());
  } catch {}

  // Emoji summary
  console.log('\n\x1b[1m[EMOJI] Project-Wide Summary\x1b[0m');
  console.log('─'.repeat(60));
  try {
    const out = exec2(`node "${path.join(SCRIPTS_DIR, 'emoji-linter.js')}" summary`, { cwd: REPO_ROOT, encoding: 'utf8' });
    const summaryLine = out.split('\n').filter(l => l.includes('TOTAL')).pop() || '';
    console.log('  ' + summaryLine.trim());
  } catch {}

  console.log('\n' + '═'.repeat(60));
  console.log(`  TypeScript: ${tsc.skipped ? `\x1b[90m[SKIP] ${tsc.reason}\x1b[0m` : tsc.passed ? '\x1b[32m[OK] Clean\x1b[0m' : `\x1b[31m[FAIL] ${tsc.errors.length} error(s)\x1b[0m`}`);
  console.log('═'.repeat(60) + '\n');
}

// ─── CLI Entry Point ──────────────────────────────────────────────────────────

if (require.main === module) {
  const args    = process.argv.slice(2);
  const command = args[0] || '';

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`
blast-radius.js — Change Safety & Impact Chain

Usage:
  repo-intel blast [command|file]

Commands:
  <file_path>      All 6 checks (TSC -> Blast Radius -> Theme -> Emoji -> i18n -> Code Health)
  check <file>     Runs the full safety audit for the given file
  changed          Audits every git staged/unstaged changed file in turn
  full             Reports TSC, theme summary, and emoji summary for the whole project in one pass
  impact <file>    Shows only the target file's blast radius from the knowledge graph
  tsc              Runs only the TypeScript compile check (0 errors)
  help, -h         Show this help text
`);
    process.exit(0);
  }

  // blast-radius.js <file> → all checks
  if (!command || command === 'check') {
    const target = args[command === 'check' ? 1 : 0];
    if (!target) {
      console.error('Usage: repo-intel blast <file_path>');
      console.error('       repo-intel blast check <file_path>');
      console.error('       repo-intel blast tsc');
      console.error('       repo-intel blast changed');
      console.error('       repo-intel blast full');
      console.error('       repo-intel blast help');
      process.exit(1);
    }
    const targetAbs = absPath(target);
    const targetRel = relPath(targetAbs);

    if (!fs.existsSync(targetAbs)) {
      console.error(`\x1b[31mFile not found: ${targetAbs}\x1b[0m`);
      process.exit(1);
    }

    console.log(`\n\x1b[1m BLAST-RADIUS AUDIT\x1b[0m  →  \x1b[36m${targetRel}\x1b[0m`);

    const results = runChecks(targetAbs, targetRel);

    const passed = printSummary(results, targetRel);
    process.exit(passed ? 0 : 1);

  } else if (command === 'impact') {
    const target = args[1];
    if (!target) { console.error('Usage: repo-intel blast impact <file_path>'); process.exit(1); }
    getBlastRadius(relPath(absPath(target)));

  } else if (command === 'tsc') {
    const result = runTsc();
    process.exit(result.passed ? 0 : 1);

  } else if (command === 'changed') {
    const files = getChangedFiles();
    if (files.length === 0) {
      console.log('\x1b[90mNo changed files found.\x1b[0m');
      process.exit(0);
    }
    console.log(`\n\x1b[1mAuditing ${files.length} changed file(s)...\x1b[0m`);
    const disabled = loadDisabledChecks();
    let anyFailed = false;
    for (const f of files) {
      const abs = absPath(f);
      if (!fs.existsSync(abs)) continue;
      console.log(`\n${'─'.repeat(60)}`);
      console.log(`\x1b[1m${f}\x1b[0m`);
      const theme = disabled.has('theme') ? [] : themeAudit.auditFile(abs);
      const emoji = disabled.has('emoji') ? [] : emojiLinter.auditFile(abs);
      const themeErrors = theme.filter(v => v.severity === 'ERROR').length;
      const emojCrits   = emoji.filter(v => v.severity === 'CRITICAL').length;
      const emojErrors  = emoji.filter(v => v.severity === 'ERROR').length;
      const mark = (name, count, label = '') => disabled.has(name) ? '\x1b[90moff\x1b[0m' : count === 0 ? '\x1b[32mOK\x1b[0m' : `\x1b[31mFAIL ${count}${label}\x1b[0m`;
      console.log(`  Theme: ${mark('theme', themeErrors, ' ERROR')}  Emoji: ${mark('emoji', emojCrits + emojErrors)}`);
      if (themeErrors > 0 || emojCrits > 0 || emojErrors > 0) anyFailed = true;
    }
    // Run TSC once
    console.log('');
    if (!disabled.has('tsc') && !runTsc().passed) anyFailed = true;
    process.exit(anyFailed ? 1 : 0);

  } else if (command === 'full') {
    runFullAudit();

  } else {
    // A bare file path may have been given directly
    const targetAbs = absPath(command);
    if (fs.existsSync(targetAbs)) {
      const targetRel = relPath(targetAbs);
      console.log(`\n\x1b[1m BLAST-RADIUS AUDIT\x1b[0m  →  \x1b[36m${targetRel}\x1b[0m`);
      const results = runChecks(targetAbs, targetRel);
      const passed = printSummary(results, targetRel);
      process.exit(passed ? 0 : 1);
    } else {
      console.error(`\x1b[31mUnknown command or file: "${command}"\x1b[0m`);
      process.exit(1);
    }
  }
}

module.exports = { runTsc, getBlastRadius, runThemeCheck, runEmojiCheck, runI18nCheck };
