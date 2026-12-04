// Shared test utilities. Every test runs the real CLI against a throwaway project,
// isolated from the developer's own provider settings and API keys.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');

function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(REPO_INTELLIGENCE_|OLLAMA_)|_API_KEY$/.test(key)));
  return { ...env, NO_COLOR: '1', ...extra };
}

/** Create a temporary project that is removed when the test finishes. */
function createProject(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-intel-test-'));
  // Processes working inside the project must exit before Windows lets it be removed.
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const project = {
    root,
    defer: (cleanup) => cleanups.push(cleanup),
    path: (rel) => path.join(root, rel),
    exists: (rel) => fs.existsSync(path.join(root, rel)),
    read: (rel) => fs.readFileSync(path.join(root, rel), 'utf8'),
    json: (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')),
    write(rel, content) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    },
    remove: (rel) => fs.rmSync(path.join(root, rel), { recursive: true, force: true }),
    nodes: () => project.json('ai-reports/knowledge_graph.json').nodes,
    /** Run the CLI inside the project. Resolves with the exit code and combined output. */
    cli: (args, env) => new Promise((resolve) => {
      execFile(process.execPath, [CLI, ...args], { cwd: root, env: cleanEnv(env), timeout: 60000 },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, output: stdout + stderr }));
    }),
  };
  for (const [rel, content] of Object.entries(files)) project.write(rel, content);
  return project;
}

/** A stand-in for the Ollama API. Set `mode` to 'ok', 'bad' (unusable output), or 'down'. */
async function startFakeOllama(t) {
  const fake = { mode: 'ok', calls: 0, delay: 0, active: 0, peak: 0, rateLimits: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      fake.calls++;
      if (fake.rateLimits > 0) {
        fake.rateLimits--;
        res.writeHead(429, { 'retry-after': '0' });
        return res.end('slow down');
      }
      if (fake.mode === 'down') {
        res.statusCode = 500;
        return res.end('unavailable');
      }
      fake.peak = Math.max(fake.peak, ++fake.active);
      setTimeout(() => {
        fake.active--;
        res.end(JSON.stringify({ response: fake.mode === 'bad' ? 'not json' : '{"purpose":"Provides a value."}' }));
      }, fake.delay);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  fake.env = { OLLAMA_HOST: `http://127.0.0.1:${server.address().port}` };
  return fake;
}

module.exports = { ROOT, cleanEnv, createProject, startFakeOllama };
