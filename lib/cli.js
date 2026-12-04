// lib/cli.js — `repo-intel <tool> <command> [arg]` dispatcher.
// Zero-config: the target repo is process.cwd() (when the package is run via
// npx from inside a project, the right directory comes automatically).

const { version } = require('../package.json');
const { TOOLS } = require('./tools');
const { runScript, resolveTargetRepo } = require('./run-script');
const { applySelectionFlags, runLlmCommand } = require('./llm-cli');
const { startWatcher } = require('./watcher');
const { runInit } = require('./init');
const { runChecksCommand } = require('./checks');

function printHelp() {
  const lines = [
    `repo-intel v${version}`,
    '',
    'Usage:',
    '  repo-intel <tool> <command> [arg]',
    '  repo-intel init [--file <path>]       → add agent instructions to this project',
    '  repo-intel checks [enable|disable <name>...]',
    '                                         → choose which blast checks apply',
    '  repo-intel mcp                 → start the MCP server over stdio',
    '  repo-intel watch                → start the knowledge-graph watcher (--once: index and exit)',
    '                    --no-llm           → build the graph without any model',
    '                    --reindex          → analyze every file again and renew summaries',
    '                    --concurrency <n>  → parallel model requests (cloud: 4, local: 1)',
    '  repo-intel list                 → list every tool and its commands',
    '  repo-intel providers            → list the supported LLM providers',
    '  repo-intel models               → list the models of the selected provider',
    '  repo-intel config [show|select|set <key> <value>|reset]',
    '                                         → select and persist the provider and model',
    '',
    'Selection flags:',
    '  --provider <id>  --model <id>  --base-url <url>',
    '  --embed-provider <id>  --embed-model <id>',
    '',
    'Tools (alias — full name):',
    ...TOOLS.map(t => `  ${t.alias.padEnd(10)} ${t.name.padEnd(18)} ${t.commands.join('/')}`),
    '',
    'Examples:',
    '  repo-intel kg query storage',
    '  repo-intel route screen /note/[id]',
    '  repo-intel blast check app/foo.tsx',
    '  repo-intel watch --once --no-llm',
    '  repo-intel watch --provider anthropic --model claude-haiku-5-5',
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
  let args;
  try {
    args = applySelectionFlags(argv);
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  const [first, ...rest] = args;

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

  if (first === 'providers' || first === 'models' || first === 'config') {
    runLlmCommand(first, rest, resolveTargetRepo()).catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
    return null; // asynchronous — the exit code is set when the command settles
  }

  if (first === 'checks') {
    try {
      runChecksCommand(rest, resolveTargetRepo());
      return 0;
    } catch (err) {
      console.error(err.message);
      return 1;
    }
  }

  if (first === 'init') {
    try {
      runInit(rest, resolveTargetRepo());
      return 0;
    } catch (err) {
      console.error(err.message);
      return 1;
    }
  }

  if (first === 'watch') {
    startWatcher({ root: resolveTargetRepo(), once: rest.includes('--once'), llm: !rest.includes('--no-llm'), reindex: rest.includes('--reindex') }).catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
    return null;
  }

  const tool = findTool(first);
  if (!tool) {
    console.error(`Unknown tool: "${first}". To see every tool: repo-intel list`);
    return 1;
  }

  const { exitCode } = runScript(tool.scriptFile, rest, { stripAnsi: false, inheritStdio: true });
  return exitCode ?? 0;
}

module.exports = { runCli, printHelp };
