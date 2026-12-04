// lib/run-script.js — shared helper that runs scripts/*.js as a child process
// against the target repo. Used by both the MCP server and the CLI.

const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS_DIR = path.join(__dirname, '..', 'scripts');

// Zero-config: the target repo defaults to process.cwd() (when the package is
// run via npx from inside the target project, the right directory comes for
// free). REPO_INTELLIGENCE_TARGET is only an escape hatch for advanced/edge cases.
function resolveTargetRepo() {
  return process.env.REPO_INTELLIGENCE_TARGET || process.cwd();
}

function runScript(scriptFile, args, { targetRepo = resolveTargetRepo(), stripAnsi = true, inheritStdio = false } = {}) {
  const result = spawnSync(process.execPath, [path.join(SCRIPTS_DIR, scriptFile), ...args], {
    cwd: targetRepo,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 120000,
    stdio: inheritStdio ? 'inherit' : undefined,
    env: { ...process.env, ...(stripAnsi ? { FORCE_COLOR: '0', NO_COLOR: '1' } : {}) },
  });

  if (inheritStdio) {
    return { exitCode: result.status };
  }

  const parts = [];
  if (result.stdout) parts.push(result.stdout);
  if (result.stderr) parts.push(result.stderr);
  if (result.error) parts.push(`[spawn error] ${result.error.message}`);
  if (result.signal) parts.push(`[killed by signal] ${result.signal}`);

  const joined = parts.join('\n');
  const text = (stripAnsi ? joined.replace(/\x1b\[[0-9;]*m/g, '') : joined).trim();
  return { text: text || '(empty output)', exitCode: result.status };
}

module.exports = { SCRIPTS_DIR, resolveTargetRepo, runScript };
