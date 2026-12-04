// lib/cli.js — `repo-intelligence <tool> <command> [arg]` dispatcher.
// Zero-config: the target repo is process.cwd() (when the package is run via
// npx from inside a project, the right directory comes automatically).

const path = require('path');
const { version } = require('../package.json');
const { TOOLS } = require('./tools');
const { runScript, resolveTargetRepo } = require('./run-script');

function printHelp() {
  const lines = [
    `repo-intelligence v${version}`,
    '',
    'Usage:',
    '  repo-intelligence <tool> <command> [arg]',
    '  repo-intelligence mcp                 → start the MCP server over stdio',
    '  repo-intelligence watch                → start the knowledge-graph watcher (requires Bun + Ollama)',
    '  repo-intelligence list                 → list every tool and its commands',
    '',
    'Tools (alias — full name):',
    ...TOOLS.map(t => `  ${t.alias.padEnd(10)} ${t.name.padEnd(18)} ${t.commands.join('/')}`),
    '',
    'Examples:',
    '  repo-intelligence kg query storage',
    '  repo-intelligence route screen /note/[id]',
    '  repo-intelligence blast check app/foo.tsx',
    '',
    'The target repo defaults to process.cwd(). To target a different directory,',
    'set the REPO_INTELLIGENCE_TARGET environment variable.',
  ];
  console.log(lines.join('\n'));
}

function findTool(aliasOrName) {
  return TOOLS.find(t => t.alias === aliasOrName || t.name === aliasOrName || t.scriptFile === aliasOrName);
}

function runCli(argv) {
  const [first, ...rest] = argv;

  if (!first || first === 'help' || first === '--help' || first === '-h') {
    printHelp();
    return 0;
  }

  if (first === 'list') {
    for (const t of TOOLS) {
      console.log(`${t.alias} (${t.name}) — ${t.description}`);
      console.log(`  commands: ${t.commands.join(', ')}`);
    }
    return 0;
  }

  if (first === 'mcp') {
    require('../mcp-server.js');
    return null; // long-running process — exit-code handling belongs to the server
  }

  if (first === 'watch') {
    const { spawnSync } = require('child_process');
    const analysisPath = path.join(__dirname, '..', 'analysis.tsx');
    const result = spawnSync('bun', ['run', analysisPath], { cwd: resolveTargetRepo(), stdio: 'inherit' });
    if (result.error) {
      console.error('`bun` was not found. The knowledge-graph watcher (an optional feature) requires Bun and a local Ollama server.');
      console.error('Install: https://bun.sh  ·  Ollama: https://ollama.com');
      return 1;
    }
    return result.status ?? 0;
  }

  const tool = findTool(first);
  if (!tool) {
    console.error(`Unknown tool: "${first}". To see every tool: repo-intelligence list`);
    return 1;
  }

  const { exitCode } = runScript(tool.scriptFile, rest, { stripAnsi: false, inheritStdio: true });
  return exitCode ?? 0;
}

module.exports = { runCli, printHelp };
