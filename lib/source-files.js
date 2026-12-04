// lib/source-files.js — which files the knowledge graph covers, and how to parse them.

const fs = require('fs');
const ts = require('typescript');

const TYPESCRIPT_RE = /\.tsx?$/;
const JAVASCRIPT_RE = /\.[mc]?jsx?$/;
const CODE_FILE_RE = /\.(tsx?|[mc]?jsx?)$/;
// Bundled output is large and written on very long lines; it says nothing about the project.
const BUNDLE_MIN_LENGTH = 50000;
const BUNDLE_LINE_LENGTH = 500;

function scriptKind(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.ts')) return ts.ScriptKind.TS;
  // React Native projects commonly write JSX in plain ".js" files.
  return ts.ScriptKind.JSX;
}

function languageOf(filePath) {
  const base = TYPESCRIPT_RE.test(filePath) ? 'TypeScript' : 'JavaScript';
  if (filePath.endsWith('.tsx')) return base + ' (TSX)';
  return filePath.endsWith('.jsx') ? base + ' (JSX)' : base;
}

function isBundle(filePath) {
  if (!JAVASCRIPT_RE.test(filePath)) return false;
  if (/\.min\.[mc]?js$/.test(filePath)) return true;
  if (fs.statSync(filePath).size < BUNDLE_MIN_LENGTH) return false;
  const content = fs.readFileSync(filePath, 'utf8');
  return content.length / content.split('\n').length > BUNDLE_LINE_LENGTH;
}

module.exports = { CODE_FILE_RE, JAVASCRIPT_RE, scriptKind, languageOf, isBundle };
