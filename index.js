// index.js — @metaframelabs/repo-intelligence programmatic entry point.
// Most consumers will use this package via the `repo-intelligence` /
// `repo-intelligence-mcp` bin commands instead of requiring it directly.

const detect = require('./lib/detect');
const { TOOLS } = require('./lib/tools');
const { runScript, resolveTargetRepo, SCRIPTS_DIR } = require('./lib/run-script');
const { runCli } = require('./lib/cli');

module.exports = {
  detect,
  TOOLS,
  runScript,
  resolveTargetRepo,
  SCRIPTS_DIR,
  runCli,
};
