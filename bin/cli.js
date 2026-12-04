#!/usr/bin/env node
const { runCli } = require('../lib/cli');
const code = runCli(process.argv.slice(2));
if (typeof code === 'number') process.exit(code);
