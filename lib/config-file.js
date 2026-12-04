// lib/config-file.js — raw access to repo-intelligence.config.json. The file is
// shared by several features, so each writer must preserve the others' keys.

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = 'repo-intelligence.config.json';

const configPath = (root) => path.join(root, CONFIG_FILE);

function readRawConfig(root) {
  const file = configPath(root);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    throw new Error(`Could not parse ${CONFIG_FILE}: ${err.message}`);
  }
}

/** Write the whole document. An empty one removes the file. */
function writeRawConfig(root, config) {
  if (!Object.keys(config).length) fs.rmSync(configPath(root), { force: true });
  else fs.writeFileSync(configPath(root), JSON.stringify(config, null, 2) + '\n');
}

module.exports = { CONFIG_FILE, configPath, readRawConfig, writeRawConfig };
