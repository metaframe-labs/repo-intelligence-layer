# @metaframelabs/repo-intelligence

> **Archived: this project is no longer maintained.**
> In small A/B tests on two React Native projects, coding agents using these tools saved no meaningful number of tokens compared with ordinary file search: five lookup questions came out about even (164/164 correct answers against 162/164), and one code change cost slightly more tokens and more time for the same result.
> The graph also does not list interfaces, types, or constants. The samples were small, so treat the figures as indicative.

**Not just another dependency graph.** A zero-config semantic knowledge & closed-loop verification layer over React Native / Expo / TypeScript codebases, exposed as both an **MCP server** and a **headless CLI** — so coding agents (Claude Code, Cursor, Gemini CLI, and similar) get repeatable answers about imports, impact, routes, translations, and Supabase usage, derived from the code structure instead of ad hoc text searches.

Instead of consuming raw files, agents query compact semantic metadata and run deterministic guardrails — dramatically reducing context usage while preserving architectural integrity.

**Zero-config:** every tool resolves its target repo from `process.cwd()` by default. There is no project-specific setup file — paths, source directories, routing convention (Expo Router or classic React Navigation), and i18n layout are all auto-detected per-project at run time.

---

## Install & Use

### As an MCP server (recommended for Claude Code)

One-line setup with the Claude Code CLI:

```bash
claude mcp add repo-intelligence -- npx -y --package=@metaframelabs/repo-intelligence repo-intel-mcp
```

(`--package=<name>` is needed because this package exposes two bin commands — `repo-intel` and `repo-intel-mcp` — so npx needs to be told which package to fetch before it runs the second one.)

Or add it to your project's `.mcp.json` directly:

```json
{
  "mcpServers": {
    "repo-intelligence": {
      "command": "npx",
      "args": ["-y", "--package=@metaframelabs/repo-intelligence", "repo-intel-mcp"]
    }
  }
}
```

No `env` block is needed — the server infers the target repo from the directory it's launched in. Set `REPO_INTELLIGENCE_TARGET` only if you need to point it at a different directory than `cwd`.

### As a CLI

```bash
npx -y --package=@metaframelabs/repo-intelligence repo-intel <tool> <command> [arg]
```

Or install it into the project so teammates get the same version:

```bash
npm install --save-dev @metaframelabs/repo-intelligence
npx repo-intel list
```

```bash
repo-intel kg query storage
repo-intel route screen /note/[id]
repo-intel blast check app/foo.tsx
repo-intel i18n query "Reading Mode"
repo-intel list        # show every tool + its commands
repo-intel mcp         # start the MCP server over stdio
```

---

## Automatic Graph Refresh

Before answering `kg_query` or `blast_radius`, the MCP server brings the structure of the knowledge graph up to date. No model is called and nothing is sent over the network.

- If no graph exists yet, it is created when the directory contains a `package.json` or `tsconfig.json`. It is written to `ai-reports/`.
- Changed files keep their previous summary until `repo-intel watch` regenerates it.
- Set `REPO_INTELLIGENCE_AUTO_REFRESH=0` to turn this off.
- The CLI does not refresh automatically; run `repo-intel watch --once --no-llm`.

---

## Agent Instructions

Make agents consult the repository intelligence tools first. Run once in the project root:

```bash
npx -y --package=@metaframelabs/repo-intelligence repo-intel init
```

- Adds a usage section to `CLAUDE.md` and/or `AGENTS.md`, whichever exist. If neither does, `CLAUDE.md` is created. Use `--file <path>` to choose another file.
- Adds `ai-reports/` to `.gitignore`.
- Safe to re-run: only the text between the `repo-intel` markers is replaced.

The MCP server also sends the same guidance to clients that support server instructions. Instructions steer an agent but do not enforce anything; use hooks or CI when a check must always run.

---

## Architecture & Subsystems

```
                          source files (*.ts / *.tsx / *.js / *.jsx)
                                      │
                                      ▼
                       lib/watcher.js (headless indexer, optional)
                                      ├─ TypeScript AST parser
                                      └─ LLM provider (one-line file purpose)
                                      │
                                      ▼
                         knowledge_graph.json + sidecars
                                      │
   ┌──────────────────────────────────┼──────────────────────────────────┐
   ▼                                  ▼                                  ▼
[DOMAIN NAVIGATORS]             [KNOWLEDGE GRAPH]               [CLOSED-LOOP GUARDRAIL]
• route-navigator.js            • dependencies.js               • blast-radius.js (6 gates)
• supabase-mapper.js              (query, file, deps, callers)    ├─ 1. TypeScript compiler
• i18n-indexer.js                                                 ├─ 2. Blast radius / impact
                                                                  ├─ 3. Theme token enforcer
                                                                  ├─ 4. Zero-emoji linter
                                                                  ├─ 5. i18n integrity check
                                                                  └─ 6. AST code health
```

All path/convention discovery (source dirs, Expo Router vs. React Navigation, i18n file layout, monorepo sub-apps) is handled by `lib/detect.js` — none of the tools below hardcode a project's folder structure.

---

## Tool Arsenal (CLI Reference)

Every tool is reachable two ways: `repo-intel <alias> <command> [arg]` (CLI) or as an MCP tool of the same full name, taking `{ command, arg }`.

### 1. `kg` (`kg_query`, script: `dependencies.js`) — Knowledge Graph & AST Query Engine
- `query <term>` — Search file paths, purposes, and entity names by substring.
- `file <path>` — Print an objective **Identity Card** (framework, role, risk, exports, size, stability) with every declared name. `query` results show at most 10 names per file, matching names first.
- `dependents <path>` — Who imports this file? (Direct upstream dependents).
- `deps <path>` — What does this file import? (Downstream dependencies).
- `callers <fnName>` — AST-derived caller sites with exact file references.
- `where <Component>` — JSX render sites across the codebase.
- `style <Component>` — Frequently passed props summary.
- `impact <path>` — Transitive blast radius calculation with risk rating.
- `change <path>` — Routes/screens affected if `<path>` changes.
- `similar <path>` — Structurally or semantically similar modules.
- `i18n <term>` — Delegates to the i18n indexer's reverse search.

Requires `ai-reports/knowledge_graph.json`, produced by `repo-intel watch` (see below).

### 2. `blast` (`blast_radius`) — 6-Gate Pre-Commit Safety Chain
```bash
repo-intel blast check <file_path>
```
1. **TypeScript Compilation:** Zero errors enforced by the project's own `tsc --noEmit`. Skipped when the project root has no `tsconfig.json`; fails with the reason when TypeScript is not installed.
2. **Blast Radius Analysis:** Impacted direct & indirect dependents from `knowledge_graph.json`.
3. **Design Token Audit:** Rejects hardcoded Tailwind color classes in packages that use `--theme-*` variables, and warns about rogue hex/rgb values.
4. **Zero-Emoji Enforcement:** Flags any user-visible emoji strings in UI/JSX.
5. **i18n Integrity:** Flags untranslated hardcoded UI copy and validates translation bindings.
6. **AST Code Health:** Rejects silent empty catch blocks and lingering debuggers; warns about `any` casts. An empty catch with a comment explaining it is a warning.

#### Choosing checks

All six checks are on by default. Turn off the ones that do not match your project's conventions:

```bash
repo-intel checks                       # show what is on
repo-intel checks disable emoji theme
repo-intel checks enable emoji
```

The choice is saved in `repo-intelligence.config.json` (`{ "checks": { "emoji": false } }`), so it can be committed and shared. `REPO_INTELLIGENCE_SKIP_CHECKS=tsc,i18n` skips checks for a single run. Check names: `tsc`, `impact`, `theme`, `emoji`, `i18n`, `health`. Skipped checks are listed as such in the report. The explicit `blast tsc` and `blast impact` commands always run.

Additional commands: `changed` (staged/unstaged git diff), `tsc`, `impact <path>`, `full` (whole-project summary).

### 3. `health` (`code_health`) — Zero-Dependency AST Code Health & Anti-Pattern Linter
Scans via the TypeScript Compiler API, no external lint dependency:
- Empty catch blocks (an error when silent, a warning when a comment explains it), lingering `console.*`, abandoned `debugger`, explicit `any` escapes, Rules-of-Hooks violations.
- Commands: `file <path>`, `worst`, `summary`, `scan`.

### 4. `route` (`route_navigator`) — Route Topology (Expo Router or React Navigation, auto-detected)
If an `app/` directory exists (in the repo root or any sub-app), it's read as Expo Router's file-based routing: `(groups)`, `[dynamic]` / `[...catchAll]` params, `_layout.tsx`, `+not-found`. Otherwise it falls back to parsing `<Stack.Screen>` / `<Tab.Screen>` from a classic `App.tsx` React Navigation entry point.
- `tree` — Hierarchical route/file tree.
- `map` — Full route roster with caller counts.
- `screen <route>` — Detailed identity (file, dynamic params, callers).
- `callers <route>` — Every `router.push/replace/navigate()`, `<Link href>` or `<Redirect href>` call site, plus legacy `navigation.navigate()`. Targets are read from the syntax tree, including `(group)` paths, `{ pathname }` objects, ternaries and template strings. A call only matches screens of its own app; packages built on another router (React Router, Next.js, Vue Router) are ignored. Route values used elsewhere, such as a menu entry opened later through a variable, are listed separately as possible references: any string with a `(group)` segment, or a path under a `route`, `path`, `pathname`, `href`, `screen` or `to` key. Targets assembled at run time are not followed.
- `params <route>` — Expected route params (from dynamic segments + usage scan).

### 5. `supabase` (`supabase_mapper`) — Schema, Table & RPC Mapper
Scans `.from('table')` / `.rpc('function')` call sites across all auto-detected source dirs, linking them with `supabase/migrations/*.sql`:
- `map`, `table <name>`, `who <name>`, `rpc`, `migrations`, `types [service]`, `rebuild`.
- Every query rescans the project, so the answer reflects the current code. `ai-reports/supabase_map.json` is a copy of the last result.
- Limits: only supabase-js calls are detected. Requests made directly against the REST API (`/rest/v1/<table>`) and files under top-level `scripts/` folders are not included; search for those separately.
- Returns an empty map if the project doesn't use Supabase — that's expected, not an error.

### 6. `theme` (`theme_audit`) — Design Token & Single-Theme Enforcer
- Flags static hex/rgba values outside theme-definition files, and hardcoded Tailwind color utilities in packages (nearest `package.json`) that use `--theme-*` variables. Without those variables there is nothing to replace the utilities with, so they are not reported.
- Commands: `scan`, `file <path>`, `summary`, `worst`.

### 7. `emoji` (`emoji_linter`) — Strict Zero-Emoji Enforcer
- Prioritizes `CRITICAL` user-facing JSX text/props over `WARNING`-level comments/logs.
- Commands: `scan`, `ui`, `file <path>`, `summary`, `worst`.

### 8. `i18n` (`i18n_indexer`) — Bidirectional Translation Bridge
Auto-detects `translations/*.json`, `src/i18n/locales/*.json`, `locales/<lang>/translation.json`, and `*/translations/*.tsx` (`export default {...}`) across the repo and any sub-apps.
- `query <text_or_key>` — Reverse search by translated text OR key name; shows every consuming file/line.
- `build` — Rebuild the index (`ai-reports/i18n_index.json`). Every query rebuilds it first, so results reflect deleted and renamed files.

---

## Typical Agentic Workflow

```
1. Task Arrival        → repo-intel kg query <keyword>
2. Identity Inspection  → repo-intel kg file <path>
3. Side-Effect Check    → repo-intel kg dependents <path>
4. Route Context        → repo-intel route screen <route>
5. Schema Context       → repo-intel supabase table <TableName>
6. Localization         → repo-intel i18n query <text>
7. Implementation       → Native AI edits (never blind string replacement)
8. Closed-Loop Gate     → repo-intel blast check <path>  (all 6 gates must pass)
```

---

## Optional: Knowledge-Graph Indexer

`kg`/`blast`'s `impact` rely on `ai-reports/knowledge_graph.json`. Build and refresh it with the headless indexer, which runs on Node.js. A model is optional: it only adds a one-line summary per file, using the selected [LLM provider](#provider--model-selection) (default: a local [Ollama](https://ollama.com) server).

```bash
repo-intel watch --once --no-llm   # structure only: no model, no API key, no network
repo-intel watch --once --reindex  # analyze every file again and regenerate all summaries
repo-intel watch --once     # index new and changed files, then exit (CI, hooks, agents)
repo-intel watch            # keep indexing as files change
repo-intel watch --provider lmstudio --model <model-id>
```

- With `--no-llm`, dependencies, dependents, impact, routes, and entities are all available. Only the file summaries are empty, so `kg query` cannot match on them.
- A later run without `--no-llm` adds the missing summaries. A file that changes and is re-indexed without a model keeps its previous summary until a later run regenerates it.
- Failed summaries are retried: on the next `--once` run, or with increasing delays (30 seconds up to 10 minutes) in watch mode. If the provider fails three times in a row, the rest of the changes are indexed without summaries. A model that returns unusable output three times for a file is not asked again until the file or the model changes.
- The graph covers `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, and `.cjs` files. JavaScript in dot files and dot folders and minified bundles are left out. With a model, every covered file gets a summary.
- Dependencies are read from the TypeScript AST: `import`, `export ... from`, `import()`, `require()`, and `import()` types. Specifiers built from variables are not resolved.
- After upgrading the package, run the indexer once: graphs built by an older analyzer are refreshed, and existing summaries are kept.
- Deleted and moved files are removed from the graph. When files are added or removed, the structure of the others is re-read (without model calls) so that imports resolve correctly.
- Files shorter than 50 characters, such as one-line barrels, are indexed without a summary.
- Cloud providers (Anthropic, OpenAI, Google Gemini, OpenRouter) process 4 files in parallel; local and OpenAI-compatible servers process 1. Override with `--concurrency <n>` or `REPO_INTELLIGENCE_CONCURRENCY` (1-32). For Ollama, also raise `OLLAMA_NUM_PARALLEL` on the server.
- Rate limits and temporary overload (HTTP 429, 503, 529) are retried up to three times, honoring `Retry-After`.
- While summaries are generated, the graph is saved every few seconds.
- `--reindex` is useful after changing the model or upgrading the package. Old summaries stay in place until new ones arrive, and an interrupted or failed run resumes with the next `watch`. With a cloud provider it makes one billable request per file. Combined with `--no-llm`, only the structure is re-read.
- Incremental: only new or changed files are re-analyzed (content-hash based).
- Progress is logged to stderr. No server is started and no port is opened.
- Everything else in this package works without it — the indexer only feeds the graph-dependent commands.

---

## Provider & Model Selection

The indexer (file summaries) and `kg similar` (embeddings) are the only features that call a model. Both default to local Ollama.

| Provider id | Service | API key variable | Default model | Embeddings |
| --- | --- | --- | --- | --- |
| `ollama` | Local Ollama | none | `gemma4:12b` | Yes |
| `lmstudio` | Local LM Studio server | none | none, choose one | Yes (choose a model) |
| `anthropic` | Anthropic | `ANTHROPIC_API_KEY` | `claude-haiku-5-5` | No |
| `openai` | OpenAI | `OPENAI_API_KEY` | none, choose one | Yes |
| `google` | Google Gemini | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | none, choose one | Yes |
| `openrouter` | OpenRouter | `OPENROUTER_API_KEY` | none, choose one | No |
| `openai-compatible` | vLLM, LiteLLM, llama.cpp, etc. | `REPO_INTELLIGENCE_API_KEY` (optional) | none, choose one | Yes |

### Commands

```bash
repo-intel providers                     # list supported providers
repo-intel models --provider openai      # list the models a provider reports
repo-intel config                        # interactive provider and model picker
repo-intel config show                   # print the active selection and its status
repo-intel config set provider anthropic
repo-intel config set model claude-haiku-5-5
repo-intel config reset
```

### Local providers

```bash
# Ollama (default provider, http://localhost:11434), with a non-default model
repo-intel watch --once --model gemma4:26b

# LM Studio (start its local server first, http://localhost:1234/v1)
repo-intel models --provider lmstudio
repo-intel config set provider lmstudio
repo-intel config set model <model-id>
```

### Precedence

1. CLI flags: `--provider`, `--model`, `--base-url`, `--embed-provider`, `--embed-model`
2. Environment variables: `REPO_INTELLIGENCE_PROVIDER`, `REPO_INTELLIGENCE_MODEL`, `REPO_INTELLIGENCE_BASE_URL`, `REPO_INTELLIGENCE_API_KEY`, `REPO_INTELLIGENCE_EMBED_PROVIDER`, `REPO_INTELLIGENCE_EMBED_MODEL`, `REPO_INTELLIGENCE_EMBED_BASE_URL`
3. Project config file: `repo-intelligence.config.json`
4. Built-in defaults

`OLLAMA_HOST` and `OLLAMA_EMBED_MODEL` are also honored.

```json
{
  "provider": "anthropic",
  "model": "claude-haiku-5-5",
  "embedProvider": "ollama",
  "embedModel": "nomic-embed-text"
}
```

### Security and privacy

- API keys are read from the environment only. Base URLs come from flags or the environment. Neither is read from the config file.
- With a cloud provider, file paths, entity names, and import lists are sent to that service. Raw source code is not sent. Cloud calls may incur costs; the indexer makes one request per new or changed file.
- Switching the model affects files analyzed from then on. To regenerate every summary, run `repo-intel watch --once --reindex`.

---

## Development

```bash
npm install
npm test      # Node.js built-in test runner; no model, API key, or network access needed
```

Tests run automatically before `npm version` and `npm publish`.
