// lib/imports.js — module references of a TypeScript source file, read from the
// AST so that comments and strings are never mistaken for imports.

const ts = require('typescript');

// Returns the string node naming a module, if `node` references one.
function specifierOf(node) {
  // import ... from 'x'  /  export ... from 'x'
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  // import x = require('x')
  if (ts.isExternalModuleReference(node)) return node.expression;
  // type T = import('x').T
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  // import('x')  /  require('x')
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const loads = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require');
    if (loads) return node.arguments[0];
  }
  return undefined;
}

/**
 * List every statically known module reference, in source order. Dynamic
 * references built from variables cannot be resolved and are not reported.
 * @returns {{spec: string, line: number}[]}
 */
function findModuleReferences(filePath, content) {
  const kind = /x$/.test(filePath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);
  const references = [];

  (function visit(node) {
    const specifier = specifierOf(node);
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(specifier.getStart(sourceFile));
      references.push({ spec: specifier.text, line: line + 1 });
    }
    ts.forEachChild(node, visit);
  })(sourceFile);

  return references;
}

module.exports = { findModuleReferences };
