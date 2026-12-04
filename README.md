# @metaframelabs/repo-intelligence

**Not just another dependency graph.** A zero-config semantic knowledge & closed-loop verification layer over React Native / Expo / TypeScript codebases, exposed as both an **MCP server** and a **CLI** — so coding agents (Claude Code, Cursor, Gemini CLI, and similar) can navigate, reason, and act with architectural certainty without repeatedly burning tens of thousands of tokens reading raw source files.

Instead of consuming raw files, agents query compact semantic metadata and run deterministic guardrails — dramatically reducing context usage while preserving architectural integrity.

**Zero-config:** every tool resolves its target repo from `process.cwd()` by default. There is no project-specific setup file — paths, source directories, routing convention (Expo Router or classic React Navigation), and i18n layout are all auto-detected per-project at run time.

---

## Install & Use

### As an MCP server (recommended for Claude Code)

One-line setup with the Claude Code CLI:

```bash
claude mcp add repo-intelligence -- npx -y --package=@metaframelabs/repo-intelligence repo-intelligence-mcp
```

(`--package=<name>` is needed because this package exposes two bin commands — `repo-intelligence` and `repo-intelligence-mcp` — so npx needs to be told which package to fetch before it runs the second one.)

Or add it to your project's `.mcp.json` directly:

```json
{
  "mcpServers": {
    "repo-intelligence": {
      "command": "npx",
      "args": ["-y", "--package=@metaframelabs/repo-intelligence", "repo-intelligence-mcp"]
    }
  }
}
```

No `env` block is needed — the server infers the target repo from the directory it's launched in. Set `REPO_INTELLIGENCE_TARGET` only if you need to point it at a different directory than `cwd`.

### As a CLI

```bash
npx -y @metaframelabs/repo-intelligence <tool> <command> [arg]
```

Or install it into the project so teammates get the same version:

```bash
npm install --save-dev @metaframelabs/repo-intelligence
npx repo-intelligence list
```

```bash
repo-intelligence kg query storage
repo-intelligence route screen /note/[id]
repo-intelligence blast check app/foo.tsx
repo-intelligence i18n query "Reading Mode"
repo-intelligence list        # show every tool + its commands
repo-intelligence mcp         # start the MCP server over stdio
```

---

## Architecture & Subsystems

```
                          source files (*.ts / *.tsx)
                                      │
                                      ▼
                        analysis.tsx (Bun Watcher, optional)
                                      ├─ TypeScript AST parser
                                      └─ Local Ollama sidecar (JSON / Markdown)
                                      │
                                      ▼
                         knowledge_graph.json + sidecars
                                      │
   ┌──────────────────────────────────┼──────────────────────────────────┐
   ▼                                  ▼                                  ▼
[DOMAIN NAVIGATORS]             [KNOWLEDGE GRAPH]               [CLOSED-LOOP GUARDRAIL]
• route-navigator.js            • depencies.js                  • blast-radius.js (6 gates)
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

Every tool is reachable two ways: `repo-intelligence <alias> <command> [arg]` (CLI) or as an MCP tool of the same full name, taking `{ command, arg }`.

### 1. `kg` (`kg_query`, script: `depencies.js`) — Knowledge Graph & AST Query Engine
- `query <term>` — Search file paths, purposes, and entity names by substring.
- `file <path>` — Print an objective **Identity Card** (framework, role, risk, exports, size, stability).
- `dependents <path>` — Who imports this file? (Direct upstream dependents).
- `deps <path>` — What does this file import? (Downstream dependencies).
- `callers <fnName>` — AST-derived caller sites with exact file references.
- `where <Component>` — JSX render sites across the codebase.
- `style <Component>` — Frequently passed props summary.
- `impact <path>` — Transitive blast radius calculation with risk rating.
- `change <path>` — Routes/screens affected if `<path>` changes.
- `similar <path>` — Structurally or semantically similar modules.
- `i18n <term>` — Delegates to the i18n indexer's reverse search.

Requires `ai-reports/knowledge_graph.json`, produced by the optional `analysis.tsx` watcher (see below).

### 2. `blast` (`blast_radius`) — 6-Gate Pre-Commit Safety Chain
```bash
repo-intelligence blast check <file_path>
```
1. **TypeScript Compilation:** Zero errors enforced via `tsc --noEmit`.
2. **Blast Radius Analysis:** Impacted direct & indirect dependents from `knowledge_graph.json`.
3. **Design Token Audit:** Rejects hardcoded Tailwind color classes and rogue hex/rgb values.
4. **Zero-Emoji Enforcement:** Flags any user-visible emoji strings in UI/JSX.
5. **i18n Integrity:** Flags untranslated hardcoded UI copy and validates translation bindings.
6. **AST Code Health:** Flags silent empty catch blocks, lingering debuggers, and reckless `any` casts.

Additional commands: `changed` (staged/unstaged git diff), `tsc`, `impact <path>`, `full` (whole-project summary).

### 3. `health` (`code_health`) — Zero-Dependency AST Code Health & Anti-Pattern Linter
Scans via the TypeScript Compiler API, no external lint dependency:
- Empty catch blocks, lingering `console.*`, abandoned `debugger`, explicit `any` escapes, Rules-of-Hooks violations.
- Commands: `file <path>`, `worst`, `summary`, `scan`.

### 4. `route` (`route_navigator`) — Route Topology (Expo Router or React Navigation, auto-detected)
If an `app/` directory exists (in the repo root or any sub-app), it's read as Expo Router's file-based routing: `(groups)`, `[dynamic]` / `[...catchAll]` params, `_layout.tsx`, `+not-found`. Otherwise it falls back to parsing `<Stack.Screen>` / `<Tab.Screen>` from a classic `App.tsx` React Navigation entry point.
- `tree` — Hierarchical route/file tree.
- `map` — Full route roster with caller counts.
- `screen <route>` — Detailed identity (file, dynamic params, callers).
- `callers <route>` — Every `router.push/replace/navigate()` or `<Link href>` call site, plus legacy `navigation.navigate()`.
- `params <route>` — Expected route params (from dynamic segments + usage scan).

### 5. `supabase` (`supabase_mapper`) — Schema, Table & RPC Mapper
Scans `.from('table')` / `.rpc('function')` call sites across all auto-detected source dirs, linking them with `supabase/migrations/*.sql`:
- `map`, `table <name>`, `who <name>`, `rpc`, `migrations`, `types [service]`, `rebuild`.
- Returns an empty map if the project doesn't use Supabase — that's expected, not an error.

### 6. `theme` (`theme_audit`) — Design Token & Single-Theme Enforcer
- Flags hardcoded Tailwind color utilities and static hex/rgba values outside theme-definition files.
- Commands: `scan`, `file <path>`, `summary`, `worst`.

### 7. `emoji` (`emoji_linter`) — Strict Zero-Emoji Enforcer
- Prioritizes `CRITICAL` user-facing JSX text/props over `WARNING`-level comments/logs.
- Commands: `scan`, `ui`, `file <path>`, `summary`, `worst`.

### 8. `i18n` (`i18n_indexer`) — Bidirectional Translation Bridge
Auto-detects `translations/*.json`, `src/i18n/locales/*.json`, `locales/<lang>/translation.json`, and `*/translations/*.tsx` (`export default {...}`) across the repo and any sub-apps.
- `query <text_or_key>` — Reverse search by translated text OR key name; shows every consuming file/line.
- `build` — Rebuild the index (`ai-reports/i18n_index.json`).

---

## Typical Agentic Workflow

```
1. Task Arrival        → repo-intelligence kg query <keyword>
2. Identity Inspection  → repo-intelligence kg file <path>
3. Side-Effect Check    → repo-intelligence kg dependents <path>
4. Route Context        → repo-intelligence route screen <route>
5. Schema Context       → repo-intelligence supabase table <TableName>
6. Localization         → repo-intelligence i18n query <text>
7. Implementation       → Native AI edits (never blind string replacement)
8. Closed-Loop Gate     → repo-intelligence blast check <path>  (all 6 gates must pass)
```

---

## Optional: Live Knowledge-Graph Watcher

`kg`/`blast`'s `impact` rely on `ai-reports/knowledge_graph.json`. Build/refresh it with the optional watcher, which requires [Bun](https://bun.sh) and a local [Ollama](https://ollama.com) server (default model: `gemma4:26b`, override with `OLLAMA_HOST`/`OLLAMA_EMBED_MODEL` env vars):

```bash
repo-intelligence watch
# or directly:
bun run node_modules/@metaframelabs/repo-intelligence/analysis.tsx
```

- **Dashboard:** `http://localhost:5959` — live SSE event stream + force-directed dependency graph.
- Runs continuously, incrementally re-analyzing only changed files (content-hash based).
- Everything else in this package works without it — the watcher only feeds `kg`/`blast`'s graph-dependent commands.

---

## Programmatic API

```js
const { detect, TOOLS, runScript, resolveTargetRepo } = require('@metaframelabs/repo-intelligence');

detect.detectProjectKind(process.cwd());   // { hasExpoRouter, hasExpo, hasReactNative, ... }
detect.discoverSourceDirs(process.cwd());  // auto-detected source roots
detect.discoverAppRoots(process.cwd());    // Expo Router app/ roots (incl. monorepo sub-apps)
detect.discoverLocaleSources(process.cwd()); // i18n source files across all conventions
```
