// lib/llm.js — provider-agnostic LLM layer: provider registry, provider/model
// resolution, text generation, embeddings, and model listing. Uses the built-in
// fetch API only, so it adds no dependencies.
//
// Resolution order (highest first):
//   1. CLI flags            (--provider, --model, ...; mapped onto env vars by lib/cli.js)
//   2. Environment variables (REPO_INTELLIGENCE_*)
//   3. Project config file   (repo-intelligence.config.json)
//   4. Built-in defaults     (local Ollama)
//
// API keys and base URLs are read from the environment only. They are never
// read from the config file, so a cloned repository cannot redirect a key to
// another host.

const { CONFIG_FILE, configPath, readRawConfig, writeRawConfig } = require('./config-file');

const CONFIG_KEYS = ['provider', 'model', 'embedProvider', 'embedModel'];
const DEFAULT_PROVIDER = 'ollama';
const REQUEST_TIMEOUT_MS = 180000;
// Rate limits and temporary overload are worth waiting out.
const RETRYABLE_STATUS = new Set([429, 503, 529]);
const MAX_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 30000;
const CLOUD_CONCURRENCY = 4;
const MAX_CONCURRENCY = 32;

const PROVIDERS = {
  ollama: {
    label: 'Ollama (local)',
    baseUrl: 'http://localhost:11434',
    apiKeyEnv: null,
    defaultModel: 'gemma4:12b',
    defaultEmbedModel: 'nomic-embed-text',
    embeddings: true,
  },
  lmstudio: {
    label: 'LM Studio (local)',
    baseUrl: 'http://localhost:1234/v1',
    apiKeyEnv: [],
    defaultModel: null,
    defaultEmbedModel: null,
    embeddings: true,
  },
  anthropic: {
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKeyEnv: ['ANTHROPIC_API_KEY'],
    cloud: true,
    defaultModel: 'claude-haiku-5-5',
    defaultEmbedModel: null,
    embeddings: false,
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: ['OPENAI_API_KEY'],
    cloud: true,
    defaultModel: null,
    defaultEmbedModel: 'text-embedding-3-small',
    embeddings: true,
  },
  google: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKeyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    cloud: true,
    defaultModel: null,
    defaultEmbedModel: 'gemini-embedding-001',
    embeddings: true,
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: ['OPENROUTER_API_KEY'],
    cloud: true,
    defaultModel: null,
    defaultEmbedModel: null,
    embeddings: false,
  },
  'openai-compatible': {
    label: 'OpenAI-compatible endpoint (vLLM, LiteLLM, llama.cpp, ...)',
    baseUrl: null,
    apiKeyEnv: [],
    defaultModel: null,
    defaultEmbedModel: null,
    embeddings: true,
  },
};

function assertProvider(id) {
  if (!Object.prototype.hasOwnProperty.call(PROVIDERS, id)) {
    throw new Error(`Unknown provider "${id}". Available providers: ${Object.keys(PROVIDERS).join(', ')}.`);
  }
  return PROVIDERS[id];
}

function readConfigFile(root) {
  const parsed = readRawConfig(root);
  const config = {};
  for (const key of CONFIG_KEYS) {
    if (typeof parsed[key] === 'string' && parsed[key]) config[key] = parsed[key];
  }
  return config;
}

/** Replace the provider and model selection, leaving other settings in place. */
function writeConfigFile(root, selection) {
  const config = readRawConfig(root);
  for (const key of CONFIG_KEYS) delete config[key];
  writeRawConfig(root, { ...config, ...selection });
}

function normalizeBaseUrl(url) {
  if (!url) return null;
  const withScheme = /^https?:\/\//i.test(url) ? url : `http://${url}`;
  // OLLAMA_HOST is often set to a bind address, which is not a valid destination.
  return withScheme.replace('//0.0.0.0', '//127.0.0.1').replace(/\/+$/, '');
}

function readApiKey(providerId, override) {
  if (override) return override;
  const names = PROVIDERS[providerId].apiKeyEnv || [];
  for (const name of names) {
    if (process.env[name]) return process.env[name];
  }
  return null;
}

// A model is only inherited from a layer whose provider matches the selected one,
// so switching providers never carries over another provider's model name.
function pickModel(layers, providerId) {
  const layer = layers.find((l) => l.model && (!l.provider || l.provider === providerId));
  return layer ? layer.model : null;
}

/**
 * Resolve the text-generation settings for a project.
 * @returns {{provider: string, model: string|null, baseUrl: string|null, apiKey: string|null}}
 */
function resolveLlmConfig(root = process.cwd(), overrides = {}) {
  const env = process.env;
  const file = readConfigFile(root);
  const layers = [
    overrides,
    { provider: env.REPO_INTELLIGENCE_PROVIDER, model: env.REPO_INTELLIGENCE_MODEL },
    { provider: file.provider, model: file.model },
  ];
  const provider = (layers.find((l) => l.provider) || {}).provider || DEFAULT_PROVIDER;
  const spec = assertProvider(provider);
  // Generic base URL / key overrides belong to the environment-selected provider.
  const envApplies = !env.REPO_INTELLIGENCE_PROVIDER || env.REPO_INTELLIGENCE_PROVIDER === provider;
  const baseUrl = (envApplies && env.REPO_INTELLIGENCE_BASE_URL)
    || (provider === 'ollama' && env.OLLAMA_HOST)
    || spec.baseUrl;

  return {
    provider,
    model: pickModel(layers, provider) || spec.defaultModel,
    baseUrl: normalizeBaseUrl(baseUrl),
    apiKey: readApiKey(provider, envApplies ? env.REPO_INTELLIGENCE_API_KEY : null),
  };
}

/**
 * Resolve the embedding settings. Embeddings are selected independently of text
 * generation and stay on local Ollama unless explicitly changed.
 */
function resolveEmbedConfig(root = process.cwd()) {
  const env = process.env;
  const file = readConfigFile(root);
  const layers = [
    { provider: env.REPO_INTELLIGENCE_EMBED_PROVIDER, model: env.REPO_INTELLIGENCE_EMBED_MODEL },
    { provider: 'ollama', model: env.OLLAMA_EMBED_MODEL },
    { provider: file.embedProvider, model: file.embedModel },
  ];
  const provider = env.REPO_INTELLIGENCE_EMBED_PROVIDER || file.embedProvider || DEFAULT_PROVIDER;
  const spec = assertProvider(provider);
  if (!spec.embeddings) {
    const supported = Object.keys(PROVIDERS).filter((id) => PROVIDERS[id].embeddings);
    throw new Error(`Provider "${provider}" does not offer embeddings. Use one of: ${supported.join(', ')}.`);
  }
  const baseUrl = env.REPO_INTELLIGENCE_EMBED_BASE_URL
    || (env.REPO_INTELLIGENCE_PROVIDER === provider && env.REPO_INTELLIGENCE_BASE_URL)
    || (provider === 'ollama' && env.OLLAMA_HOST)
    || spec.baseUrl;

  return {
    purpose: 'embedding',
    provider,
    model: pickModel(layers, provider) || spec.defaultEmbedModel,
    baseUrl: normalizeBaseUrl(baseUrl),
    apiKey: readApiKey(provider, env.REPO_INTELLIGENCE_PROVIDER === provider ? env.REPO_INTELLIGENCE_API_KEY : null),
  };
}

/**
 * How many requests to run in parallel. Cloud providers handle several at once;
 * a local server usually works through one at a time.
 */
function resolveConcurrency(config) {
  const requested = process.env.REPO_INTELLIGENCE_CONCURRENCY;
  if (!requested) return assertProvider(config.provider).cloud ? CLOUD_CONCURRENCY : 1;
  const value = Number(requested);
  if (!Number.isInteger(value) || value < 1 || value > MAX_CONCURRENCY) {
    throw new Error(`Concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}, not "${requested}".`);
  }
  return value;
}

// Honors Retry-After (in seconds); otherwise doubles from one second.
function retryDelayMs(response, attempt) {
  const header = response.headers.get('retry-after');
  const seconds = header === null ? NaN : Number(header);
  const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000 * 2 ** attempt;
  return Math.min(wait, MAX_RETRY_WAIT_MS);
}

/** Return a human-readable problem with the settings, or null when they are usable. */
function validateConfig(config, { requireModel = true } = {}) {
  const spec = assertProvider(config.provider);
  if (!config.baseUrl) return `Provider "${config.provider}" requires a base URL. Set REPO_INTELLIGENCE_BASE_URL or pass --base-url.`;
  if (spec.apiKeyEnv && spec.apiKeyEnv.length && !config.apiKey) {
    return `Provider "${config.provider}" requires an API key. Set ${spec.apiKeyEnv.join(' or ')}.`;
  }
  if (requireModel && !config.model) {
    const embedding = config.purpose === 'embedding';
    return `Provider "${config.provider}" has no default ${embedding ? 'embedding ' : ''}model. Pass ${embedding ? '--embed-model' : '--model'}, or list the available ones with: repo-intel models --provider ${config.provider}`;
  }
  return null;
}

function authHeaders(config) {
  if (config.provider === 'anthropic') return { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' };
  if (config.provider === 'google') return { 'x-goog-api-key': config.apiKey };
  return config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {};
}

async function request(config, endpoint, body, attempt = 0) {
  const res = await fetch(`${config.baseUrl}${endpoint}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...authHeaders(config) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (RETRYABLE_STATUS.has(res.status) && attempt < MAX_RETRIES) {
    await res.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs(res, attempt)));
    return request(config, endpoint, body, attempt + 1);
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`${config.provider} request failed with HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  return res.json();
}

/**
 * Generate text with the selected provider.
 * @param {object} config  Result of resolveLlmConfig().
 * @param {object} options
 * @param {string} options.prompt
 * @param {object} [options.schema]         JSON schema; requests a JSON response.
 * @param {number} [options.maxTokens]
 * @param {number} [options.temperature]    Applied to Ollama, Google, and OpenAI-compatible endpoints.
 * @param {object} [options.ollamaOptions]  Extra Ollama sampling options.
 * @returns {Promise<string>}
 */
async function generateText(config, { prompt, schema, maxTokens = 2048, temperature, ollamaOptions }) {
  const problem = validateConfig(config);
  if (problem) throw new Error(problem);

  const fullPrompt = schema
    ? `${prompt}\n\nRespond with a single JSON object matching this schema, with no other text:\n${JSON.stringify(schema)}`
    : prompt;
  let text;

  if (config.provider === 'ollama') {
    const options = { ...ollamaOptions };
    if (temperature !== undefined) options.temperature = temperature;
    const data = await request(config, '/api/generate', {
      model: config.model, prompt, format: schema, stream: false, think: false, options,
    });
    text = data.response;
  } else if (config.provider === 'anthropic') {
    const data = await request(config, '/messages', {
      model: config.model, max_tokens: maxTokens, messages: [{ role: 'user', content: fullPrompt }],
    });
    text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  } else if (config.provider === 'google') {
    const generationConfig = { maxOutputTokens: maxTokens };
    if (temperature !== undefined) generationConfig.temperature = temperature;
    if (schema) generationConfig.responseMimeType = 'application/json';
    const data = await request(config, `/models/${encodeURIComponent(config.model)}:generateContent`, {
      contents: [{ role: 'user', parts: [{ text: fullPrompt }] }], generationConfig,
    });
    const parts = data.candidates?.[0]?.content?.parts || [];
    text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
  } else {
    const body = { model: config.model, messages: [{ role: 'user', content: fullPrompt }] };
    if (config.provider === 'openai') {
      // Reasoning models reject max_tokens and non-default temperature values.
      body.max_completion_tokens = maxTokens;
    } else {
      body.max_tokens = maxTokens;
      if (temperature !== undefined) body.temperature = temperature;
    }
    const data = await request(config, '/chat/completions', body);
    text = data.choices?.[0]?.message?.content;
  }

  // Some locally served reasoning models inline their reasoning in the reply.
  if (typeof text === 'string') text = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  if (typeof text !== 'string' || !text.trim()) throw new Error(`${config.provider} returned an empty response`);
  return text.trim();
}

/** Parse the first JSON object in a model response, tolerating Markdown fences. */
function parseJsonResponse(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end < start) throw new Error('The model response did not contain a JSON object');
  return JSON.parse(text.slice(start, end + 1));
}

/**
 * Embed a single string.
 * @param {object} config  Result of resolveEmbedConfig().
 * @returns {Promise<number[]>}
 */
async function embedText(config, text) {
  const problem = validateConfig(config);
  if (problem) throw new Error(problem);

  let vector;
  if (config.provider === 'ollama') {
    vector = (await request(config, '/api/embeddings', { model: config.model, prompt: text })).embedding;
  } else if (config.provider === 'google') {
    const data = await request(config, `/models/${encodeURIComponent(config.model)}:embedContent`, {
      content: { parts: [{ text }] },
    });
    vector = data.embedding?.values;
  } else {
    vector = (await request(config, '/embeddings', { model: config.model, input: text })).data?.[0]?.embedding;
  }

  if (!Array.isArray(vector) || !vector.length) throw new Error('Empty embedding returned');
  return vector;
}

/** List the model identifiers the provider currently reports. */
async function listModels(config) {
  const problem = validateConfig(config, { requireModel: false });
  if (problem) throw new Error(problem);

  if (config.provider === 'ollama') {
    return ((await request(config, '/api/tags')).models || []).map((m) => m.name).sort();
  }
  if (config.provider === 'google') {
    const data = await request(config, '/models?pageSize=1000');
    return (data.models || []).map((m) => m.name.replace(/^models\//, '')).sort();
  }
  const query = config.provider === 'anthropic' ? '?limit=1000' : '';
  return ((await request(config, `/models${query}`)).data || []).map((m) => m.id).sort();
}

module.exports = {
  CONFIG_FILE,
  CONFIG_KEYS,
  PROVIDERS,
  assertProvider,
  configPath,
  readConfigFile,
  writeConfigFile,
  resolveLlmConfig,
  resolveEmbedConfig,
  resolveConcurrency,
  validateConfig,
  generateText,
  parseJsonResponse,
  embedText,
  listModels,
};
