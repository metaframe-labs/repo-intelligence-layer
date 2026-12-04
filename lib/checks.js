// lib/checks.js — which `blast` checks apply to a project. Every check is on by
// default; a project turns off the ones that do not match its conventions in
// repo-intelligence.config.json ({ "checks": { "emoji": false } }), and
// REPO_INTELLIGENCE_SKIP_CHECKS=emoji,theme skips more for a single run.

const { CONFIG_FILE, readRawConfig, writeRawConfig } = require('./config-file');

const CHECKS = {
  tsc: 'TypeScript compilation',
  impact: 'Blast radius from the knowledge graph',
  theme: 'Design token audit',
  emoji: 'Zero-emoji lint',
  i18n: 'Translation wiring',
  health: 'AST code health',
};

function assertCheck(name, source) {
  if (!Object.prototype.hasOwnProperty.call(CHECKS, name)) {
    throw new Error(`Unknown check "${name}" in ${source}. Available checks: ${Object.keys(CHECKS).join(', ')}.`);
  }
}

/** @returns {Set<string>} The checks switched off for this project and run. */
function disabledChecks(root = process.cwd()) {
  const disabled = new Set();
  for (const [name, enabled] of Object.entries(readRawConfig(root).checks || {})) {
    assertCheck(name, CONFIG_FILE);
    if (enabled === false) disabled.add(name);
  }
  for (const name of (process.env.REPO_INTELLIGENCE_SKIP_CHECKS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    assertCheck(name, 'REPO_INTELLIGENCE_SKIP_CHECKS');
    disabled.add(name);
  }
  return disabled;
}

function setCheck(root, name, enabled) {
  assertCheck(name, 'the command');
  const config = readRawConfig(root);
  const checks = { ...config.checks };
  if (enabled) delete checks[name];
  else checks[name] = false;
  if (Object.keys(checks).length) config.checks = checks;
  else delete config.checks;
  writeRawConfig(root, config);
}

/** `repo-intel checks [enable|disable <name>...]` */
function runChecksCommand(args, root) {
  const [action, ...names] = args;
  if (action) {
    if (!['enable', 'disable'].includes(action) || !names.length) {
      throw new Error('Usage: repo-intel checks [enable|disable <name>...]');
    }
    names.forEach((name) => assertCheck(name, 'the command')); // validate all before writing
    names.forEach((name) => setCheck(root, name, action === 'enable'));
  }
  const disabled = disabledChecks(root);
  console.log('blast checks:');
  for (const [name, label] of Object.entries(CHECKS)) {
    console.log(`  ${name.padEnd(8)} ${disabled.has(name) ? 'off' : 'on '}  ${label}`);
  }
}

module.exports = { CHECKS, disabledChecks, runChecksCommand };
