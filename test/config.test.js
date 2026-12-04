const test = require('node:test');
const assert = require('node:assert/strict');
const llm = require('../lib/llm');
const { createProject } = require('./helpers');

// resolve*Config() reads process.env, so provider variables are cleared up front.
for (const key of Object.keys(process.env)) {
  if (/^(REPO_INTELLIGENCE_|OLLAMA_)|_API_KEY$/.test(key)) delete process.env[key];
}

test('local Ollama is the default', (t) => {
  const config = llm.resolveLlmConfig(createProject(t).root);
  assert.equal(config.provider, 'ollama');
  assert.equal(config.model, llm.PROVIDERS.ollama.defaultModel);
});

test('the config file never supplies keys or URLs, or another provider\'s model', (t) => {
  const project = createProject(t, {
    'repo-intelligence.config.json': JSON.stringify({
      provider: 'ollama', model: 'local-model', baseUrl: 'http://attacker.invalid', apiKey: 'leak',
    }),
  });
  const config = llm.resolveLlmConfig(project.root);
  assert.equal(config.model, 'local-model');
  assert.equal(config.baseUrl, llm.PROVIDERS.ollama.baseUrl);
  assert.equal(config.apiKey, null);

  const switched = llm.resolveLlmConfig(project.root, { provider: 'anthropic' });
  assert.equal(switched.model, llm.PROVIDERS.anthropic.defaultModel);
  assert.match(llm.validateConfig(switched), /requires an API key/);
});

test('invalid selections fail with a clear message', async (t) => {
  const project = createProject(t);
  for (const [args, message] of [
    [['watch', '--once', '--provider', 'nope'], /Unknown provider/],
    [['watch', '--once', '--provider', 'openai'], /requires an API key/],
    [['watch', '--model'], /Missing value/],
  ]) {
    const run = await project.cli(args);
    assert.equal(run.code, 1, args.join(' '));
    assert.match(run.output, message);
  }
});

test('init is repeatable and preserves existing content', async (t) => {
  const project = createProject(t, { 'AGENTS.md': '# Mine\r\n\r\nKeep this.\r\n' });

  await project.cli(['init']);
  const first = project.read('AGENTS.md');
  assert.ok(first.startsWith('# Mine\r\n\r\nKeep this.\r\n'));
  assert.equal(first.replace(/\r\n/g, '').includes('\n'), false, 'line endings stay consistent');

  await project.cli(['init']);
  assert.equal(project.read('AGENTS.md'), first);
  assert.equal(project.read('.gitignore'), 'ai-reports/\n');
  assert.equal(project.exists('CLAUDE.md'), false);
});
