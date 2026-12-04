// lib/llm-cli.js — provider/model selection commands:
//   repo-intel providers
//   repo-intel models [--provider <id>]
//   repo-intel config [show | select | set <key> <value> | reset]
// plus the global selection flags shared by every command.

const fs = require('fs');
const readline = require('readline');
const llm = require('./llm');

const FLAG_ENV = {
  '--provider': 'REPO_INTELLIGENCE_PROVIDER',
  '--model': 'REPO_INTELLIGENCE_MODEL',
  '--concurrency': 'REPO_INTELLIGENCE_CONCURRENCY',
  '--base-url': 'REPO_INTELLIGENCE_BASE_URL',
  '--embed-provider': 'REPO_INTELLIGENCE_EMBED_PROVIDER',
  '--embed-model': 'REPO_INTELLIGENCE_EMBED_MODEL',
};

/**
 * Strip selection flags (`--flag value` or `--flag=value`) from argv and map them
 * onto environment variables, so child processes inherit the selection.
 */
function applySelectionFlags(argv) {
  const rest = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const [name, ...inline] = argv[i].split('=');
    if (!Object.prototype.hasOwnProperty.call(FLAG_ENV, name)) {
      rest.push(argv[i]);
      continue;
    }
    const value = inline.length ? inline.join('=') : argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}.`);
    flags[name] = value;
  }

  // Overriding the provider invalidates settings that belonged to the previous one.
  const dropStale = (providerFlag, providerEnv, dependentEnv) => {
    if (flags[providerFlag] && process.env[providerEnv] && process.env[providerEnv] !== flags[providerFlag]) {
      for (const name of dependentEnv) delete process.env[name];
    }
  };
  dropStale('--provider', 'REPO_INTELLIGENCE_PROVIDER',
    ['REPO_INTELLIGENCE_MODEL', 'REPO_INTELLIGENCE_BASE_URL', 'REPO_INTELLIGENCE_API_KEY']);
  dropStale('--embed-provider', 'REPO_INTELLIGENCE_EMBED_PROVIDER',
    ['REPO_INTELLIGENCE_EMBED_MODEL', 'REPO_INTELLIGENCE_EMBED_BASE_URL']);

  for (const [name, value] of Object.entries(flags)) process.env[FLAG_ENV[name]] = value;
  return rest;
}

function printProviders() {
  console.log('Available providers:\n');
  for (const [id, spec] of Object.entries(llm.PROVIDERS)) {
    console.log(`  ${id.padEnd(18)} ${spec.label}`);
    console.log(`  ${''.padEnd(18)} default model: ${spec.defaultModel || '(none, choose one)'}`);
    console.log(`  ${''.padEnd(18)} API key: ${spec.apiKeyEnv === null ? 'not required' : spec.apiKeyEnv.join(' or ') || 'REPO_INTELLIGENCE_API_KEY (optional)'}`);
    console.log(`  ${''.padEnd(18)} embeddings: ${spec.embeddings ? 'yes' : 'no'}\n`);
  }
}

async function printModels(root) {
  const config = llm.resolveLlmConfig(root);
  const models = await llm.listModels(config);
  console.log(`Models reported by ${config.provider} (${models.length}):`);
  for (const id of models) console.log(`  ${id}${id === config.model ? '  (selected)' : ''}`);
}

function showConfig(root) {
  const describe = (title, resolve) => {
    console.log(title);
    try {
      const config = resolve(root);
      console.log(`  provider : ${config.provider}`);
      console.log(`  model    : ${config.model || '(not set)'}`);
      console.log(`  base URL : ${config.baseUrl || '(not set)'}`);
      console.log(`  API key  : ${config.apiKey ? 'found in environment' : 'not set'}`);
      const problem = llm.validateConfig(config);
      console.log(`  status   : ${problem || 'ready'}`);
    } catch (err) {
      console.log(`  status   : ${err.message}`);
    }
  };
  describe('Text generation:', llm.resolveLlmConfig);
  describe('\nEmbeddings:', llm.resolveEmbedConfig);
  console.log(`\nConfig file: ${fs.existsSync(llm.configPath(root)) ? llm.configPath(root) : '(none)'}`);
}

function setConfig(root, key, value) {
  if (!llm.CONFIG_KEYS.includes(key) || !value) {
    throw new Error(`Usage: repo-intel config set <${llm.CONFIG_KEYS.join('|')}> <value>`);
  }
  const config = llm.readConfigFile(root);
  if (key === 'provider' || key === 'embedProvider') {
    const spec = llm.assertProvider(value);
    if (key === 'embedProvider' && !spec.embeddings) throw new Error(`Provider "${value}" does not offer embeddings.`);
    if (config[key] !== value) delete config[key === 'provider' ? 'model' : 'embedModel'];
  }
  config[key] = value;
  llm.writeConfigFile(root, config);
  console.log(`Saved ${key} = ${value} to ${llm.CONFIG_FILE}`);
}

async function selectInteractively(root) {
  if (!process.stdin.isTTY) {
    throw new Error('Interactive selection requires a terminal. Use: repo-intel config set <key> <value>');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question) => new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())));

  // Accepts a list number or a literal value; an empty answer takes the fallback.
  const choose = async (title, items, fallback) => {
    items.forEach((item, i) => console.log(`  ${String(i + 1).padStart(3)}. ${item}`));
    const answer = await ask(`${title}${fallback ? ` [${fallback}]` : ''}: `);
    if (!answer) return fallback;
    return /^\d+$/.test(answer) ? items[Number(answer) - 1] : answer;
  };

  try {
    const ids = Object.keys(llm.PROVIDERS);
    const current = llm.readConfigFile(root);
    const provider = await choose('Select a provider (number or id)', ids, current.provider || 'ollama');
    if (!provider) throw new Error('No provider selected.');
    const spec = llm.assertProvider(provider);

    const resolved = llm.resolveLlmConfig(root, { provider });
    let models = [];
    try {
      models = await llm.listModels(resolved);
    } catch (err) {
      console.log(`\nCould not list models: ${err.message}\nYou can still type a model id.`);
    }
    console.log('');
    const fallback = (current.provider === provider && current.model) || spec.defaultModel || '';
    const model = await choose('Select a model (number or id)', models, fallback);
    if (!model) throw new Error('No model selected.');

    llm.writeConfigFile(root, { ...current, provider, model });
    console.log(`\nSaved ${provider} / ${model} to ${llm.CONFIG_FILE}`);
    const problem = llm.validateConfig(llm.resolveLlmConfig(root, { provider, model }));
    if (problem) console.log(`Note: ${problem}`);
  } finally {
    rl.close();
  }
}

async function runLlmCommand(command, args, root) {
  if (command === 'providers') return printProviders();
  if (command === 'models') return printModels(root);

  const [sub, key, value] = args;
  if (!sub) return process.stdin.isTTY ? selectInteractively(root) : showConfig(root);
  if (sub === 'show') return showConfig(root);
  if (sub === 'select') return selectInteractively(root);
  if (sub === 'set') return setConfig(root, key, value);
  if (sub === 'reset') {
    llm.writeConfigFile(root, {});
    return console.log(`Cleared the provider and model selection in ${llm.CONFIG_FILE}; built-in defaults apply.`);
  }
  throw new Error(`Unknown config command "${sub}". Use: show, select, set, reset.`);
}

module.exports = { applySelectionFlags, runLlmCommand };
