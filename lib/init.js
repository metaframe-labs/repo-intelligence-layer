// lib/init.js — `repo-intel init [--file <path>]`: writes the agent guidance into
// the project's instruction files and ignores the generated reports in Git.
// Safe to re-run: only the section between the markers is ever replaced.

const fs = require('fs');
const path = require('path');
const { AGENT_GUIDANCE } = require('./guidance');

const START = '<!-- repo-intel:start -->';
const END = '<!-- repo-intel:end -->';
const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md'];
const IGNORE_ENTRY = 'ai-reports/';

const readIfExists = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const eolOf = (text) => (text.includes('\r\n') ? '\r\n' : '\n');

// Append `addition` to `text`, separated by `gap`, keeping the file's line endings.
function append(text, addition, gap) {
  const eol = eolOf(text);
  const head = text.trimEnd();
  const body = addition.replace(/\n/g, eol);
  return (head ? head + gap.replace(/\n/g, eol) : '') + body + eol;
}

function writeGuidance(file) {
  const current = readIfExists(file);
  const block = `${START}\n${AGENT_GUIDANCE}\n${END}`;
  const start = current.indexOf(START);
  const end = current.indexOf(END);
  let next;

  if (start === -1 && end === -1) {
    next = append(current, block, '\n\n');
  } else if (start !== -1 && end > start) {
    next = current.slice(0, start) + block.replace(/\n/g, eolOf(current)) + current.slice(end + END.length);
  } else {
    throw new Error(`${file} has an unmatched repo-intel marker. Fix or remove it, then run init again.`);
  }

  if (next === current) return 'unchanged';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next);
  return current ? 'updated' : 'created';
}

function ignoreReports(root) {
  const file = path.join(root, '.gitignore');
  const current = readIfExists(file);
  if (current.split(/\r?\n/).some((line) => /^\/?ai-reports\/?$/.test(line.trim()))) return 'unchanged';
  fs.writeFileSync(file, append(current, IGNORE_ENTRY, '\n'));
  return current ? 'updated' : 'created';
}

function parseFileFlag(args) {
  if (!args.length) return null;
  const [name, ...inline] = args[0].split('=');
  const value = inline.length ? inline.join('=') : args[1];
  const expected = inline.length ? 1 : 2;
  if (name !== '--file' || !value || args.length !== expected) {
    throw new Error('Usage: repo-intel init [--file <path>]');
  }
  return value;
}

function runInit(args, root) {
  const requested = parseFileFlag(args);
  const existing = INSTRUCTION_FILES.filter((name) => fs.existsSync(path.join(root, name)));
  const targets = requested ? [requested] : existing.length ? existing : [INSTRUCTION_FILES[0]];

  for (const name of targets) console.log(`${name}: ${writeGuidance(path.resolve(root, name))}`);
  console.log(`.gitignore: ${ignoreReports(root)}`);
  console.log(`
Next steps:
  1. Add the MCP server:
     claude mcp add repo-intelligence -- npx -y --package=@metaframelabs/repo-intelligence repo-intel-mcp
  2. Build the knowledge graph:
     npx -y --package=@metaframelabs/repo-intelligence repo-intel watch --once --no-llm
     (omit --no-llm to also generate file summaries with a model)`);
}

module.exports = { runInit };
