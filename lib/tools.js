// lib/tools.js — single, shared definition source for every tool.
// Both mcp-server.js (MCP tool list) and bin/repo-intelligence.js (CLI
// dispatcher) read from here, so nothing has to be maintained twice.

const TOOLS = [
  {
    name: 'kg_query',
    alias: 'kg',
    scriptFile: 'dependencies.js',
    description: "Knowledge graph & AST query engine. `arg`: the target of the query/file/dependents/deps/callers/where/style/impact/change/similar/i18n commands (a file path, function/component name, or search term).",
    commands: ['query', 'file', 'dependents', 'deps', 'callers', 'where', 'style', 'impact', 'change', 'similar', 'i18n'],
  },
  {
    name: 'blast_radius',
    alias: 'blast',
    scriptFile: 'blast-radius.js',
    description: 'Change-safety & impact chain. The check/impact commands take `arg` as a file path; changed/full/tsc take no argument.',
    commands: ['check', 'changed', 'full', 'impact', 'tsc'],
  },
  {
    name: 'code_health',
    alias: 'health',
    scriptFile: 'code-health.js',
    description: 'AST-based code health & anti-pattern linter. The file command takes `arg` as a file path.',
    commands: ['file', 'summary', 'worst', 'scan'],
  },
  {
    name: 'route_navigator',
    alias: 'route',
    scriptFile: 'route-navigator.js',
    description: 'File-based (Expo Router) or classic (React Navigation) route map — auto-detected. The screen/callers/params commands take `arg` as a route/screen name.',
    commands: ['map', 'screen', 'callers', 'params', 'tree'],
  },
  {
    name: 'supabase_mapper',
    alias: 'supabase',
    scriptFile: 'supabase-mapper.js',
    description: 'Supabase table/RPC mapper. The table/who commands take `arg` as a table name. An empty result is expected if the project does not use Supabase.',
    commands: ['map', 'table', 'who', 'rpc', 'migrations', 'types', 'rebuild'],
  },
  {
    name: 'theme_audit',
    alias: 'theme',
    scriptFile: 'theme-audit.js',
    description: 'Design token & theme-violation auditor. The file command takes `arg` as a file path.',
    commands: ['scan', 'file', 'summary', 'worst'],
  },
  {
    name: 'emoji_linter',
    alias: 'emoji',
    scriptFile: 'emoji-linter.js',
    description: 'Strict zero-emoji linter. The file command takes `arg` as a file path.',
    commands: ['scan', 'ui', 'file', 'summary', 'worst'],
  },
  {
    name: 'i18n_indexer',
    alias: 'i18n',
    scriptFile: 'i18n-indexer.js',
    description: "Bidirectional translation bridge. The query command takes `arg` as free text or a key name (full-text search included).",
    commands: ['query', 'build'],
  },
];

module.exports = { TOOLS };
