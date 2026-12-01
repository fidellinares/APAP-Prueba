import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

type Rule = readonly [id: string, message: string, fix: string];
type Finding = {
  rule: string;
  path: string;
  line: number;
  column: number;
  severity: 'error';
  message: string;
  fix: string;
};

const syntax: Rule = ['TS_SYNTAX', 'TypeScript source could not be parsed.',
  'Correct the TypeScript syntax.'];
const tautology: Rule = ['TS_ASSERT_TAUTOLOGY', 'A truthy literal makes the assertion unconditional.',
  'Compare each alternative explicitly or use membership.'];
const logicalExpectation: Rule = ['TS_ASSERT_LOGICAL_OPERAND', 'A logical expression does not list alternative expected values.',
  'Use explicit comparisons or assert membership in the set of valid values.'];
const wait: Rule = ['TS_FIXED_WAIT', 'A fixed delay does not observe readiness.',
  'Use Playwright auto-waiting, a web-first assertion, or a bounded condition.'];
const money: Rule = ['TS_FLOAT_MONEY', 'A number conversion can corrupt monetary arithmetic.',
  'Use Decimal.js constructed from text and apply the required rounding.'];
const xpath: Rule = ['TS_ABSOLUTE_XPATH', 'An absolute XPath couples the test to document structure.',
  'Use a role, label, or stable test ID.'];
const tls: Rule = ['TS_TLS_DISABLED', 'TLS certificate verification is disabled.',
  'Use a trusted certificate or CA bundle; see the narrow loopback exception in AGENTS.md.'];
const credential: Rule = ['TS_HARDCODED_CREDENTIAL', 'A credential is defined in source.',
  'Read it from the environment, a secret store, or an isolated fixture.'];
const swallow: Rule = ['TS_SWALLOWED_ASSERT', 'The catch block can silently swallow a failed test.',
  'Rethrow, fail explicitly, or assert the expected error.'];
const shell: Rule = ['TS_UNSAFE_COMMAND', 'The call invokes a shell rather than a fixed argument vector.',
  'Use spawn or execFile with a fixed executable and argument list, without shell.'];

function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)
      || ts.isTypeAssertionExpression(expression) || ts.isSatisfiesExpression(expression)
      || ts.isNonNullExpression(expression)) {
    expression = expression.expression;
  }
  return expression;
}

function text(node: ts.Node | undefined): string {
  if (!node) return '';
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return '';
}

function hasSecretLiteral(expression: ts.Expression): boolean {
  const value = unwrap(expression);
  return ts.isStringLiteralLike(value) && value.text.trim().length > 0;
}

function embeddedSecret(name: string, expression: ts.Expression, path: string): boolean {
  if (!isCredential(name) || !hasSecretLiteral(expression)) return false;
  const key = words(name);
  const value = text(unwrap(expression));
  return !(key === 'token_type' && value === 'bearer')
    && !(key === 'authorization' && path.startsWith('tests/') && value === 'Bearer not-a-jwt');
}

function words(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function isCredential(value: string): boolean {
  return /(?:^|[_-])(?:password|passwd|passphrase|token|secret|api[_-]?key|authorization)(?:$|[_-])/.test(
    words(value),
  );
}

function absoluteXpath(value: string): boolean {
  return /^(?:(?:xpath\s*=\s*)?\/(?!\/)|(?:xpath\s*=\s*)?\/\/html(?:\/|\[|$))/i.test(value.trim());
}

function valueIsTrue(expression: ts.Expression): boolean {
  const value = unwrap(expression);
  if (value.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (ts.isStringLiteralLike(value)) return value.text.length > 0;
  if (ts.isNumericLiteral(value)) return Number(value.text) !== 0;
  return ts.isPrefixUnaryExpression(value)
    && (value.operator === ts.SyntaxKind.MinusToken || value.operator === ts.SyntaxKind.PlusToken)
    && ts.isNumericLiteral(value.operand) && Number(value.operand.text) !== 0;
}

function contains(node: ts.Node, callback: (child: ts.Node) => boolean): boolean {
  return callback(node) || ts.forEachChild(node, (child) => contains(child, callback) || undefined) === true;
}

function moneyHint(node: ts.Node): boolean {
  return contains(node, (child) =>
    /\b(?:amount|balance|fee|commission|price|money|total|importe|monto|saldo)\b/.test(
      words(text(child)).replaceAll('_', ' '),
    ));
}

function isMoneyConversion(node: ts.CallExpression): boolean {
  if (node.arguments.some(moneyHint)) return true;
  let context = node.parent;
  while (ts.isParenthesizedExpression(context) || ts.isBinaryExpression(context)) {
    if (ts.isBinaryExpression(context) && context.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return moneyHint(context.left);
    }
    context = context.parent;
  }
  return (ts.isVariableDeclaration(context) || ts.isPropertyAssignment(context))
    && moneyHint(context.name);
}

function booleanExpression(expression: ts.Expression): ts.BinaryExpression | undefined {
  const value = unwrap(expression);
  if (ts.isBinaryExpression(value)
      && (value.operatorToken.kind === ts.SyntaxKind.BarBarToken
          || value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) {
    return value;
  }
  return undefined;
}

const locatorMethods = new Set(['locator', 'waitForSelector', 'querySelector', 'querySelectorAll', '$', '$$']);
const predicateMatchers = new Set(['toBeTruthy', 'toBeFalsy', 'toBe', 'toEqual', 'toStrictEqual']);
const equalityMatchers = new Set(['toBe', 'toEqual', 'toStrictEqual']);

export function scanTypeScript(source: string, path: string): Finding[] {
  const kind = path.toLowerCase().endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind);
  const results: Finding[] = [];
  function report(offset: number, [rule, message, fix]: Rule): void {
    const { line, character } = file.getLineAndCharacterOfPosition(offset);
    results.push({ rule, path, line: line + 1, column: character + 1, severity: 'error', message, fix });
  }

  // The parser exposes its diagnostics on SourceFile, without constructing a project or resolving imports.
  const { parseDiagnostics } = file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] };
  if (parseDiagnostics.length > 0) {
    for (const diagnostic of parseDiagnostics) report(diagnostic.start ?? 0, syntax);
    return results;
  }

  const imports = new Map<string, string>();
  const childModules = new Set(['node:child_process', 'child_process']);
  const timers = new Set(['node:timers/promises', 'timers/promises', 'node:timers', 'timers']);
  const asserts = new Set(['node:assert', 'assert', 'node:assert/strict', 'assert/strict']);
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    const category = childModules.has(module) ? 'child' : timers.has(module) ? module.replace(/^node:/, '')
      : asserts.has(module) ? 'assert' : '';
    if (!category || !clause || clause.isTypeOnly) continue;
    if (clause.name) imports.set(clause.name.text, category);
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      imports.set(clause.namedBindings.name.text, category);
    } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        if (!element.isTypeOnly) imports.set(element.name.text, `${category}.${(element.propertyName ?? element.name).text}`);
      }
    }
  }

  function importedName(expression: ts.Expression): string {
    const value = unwrap(expression);
    if (ts.isIdentifier(value)) return imports.get(value.text) ?? value.text;
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
      const base = importedName(value.expression);
      return base ? `${base}.${text(value)}` : '';
    }
    return '';
  }

  function expectCall(expression: ts.Expression): ts.CallExpression | undefined {
    let node = unwrap(expression);
    while (ts.isPropertyAccessExpression(node)) node = node.expression;
    return ts.isCallExpression(node) && text(node.expression) === 'expect' ? node : undefined;
  }

  function checkPredicate(value: ts.Expression): void {
    const expression = unwrap(value);
    const binary = booleanExpression(expression);
    if (!binary) {
      if (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken) {
        checkPredicate(expression.operand);
      }
      return;
    }
    if (binary.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const literal = [binary.left, binary.right].find(valueIsTrue);
      if (literal) report(literal.getStart(file), tautology);
    }
    checkPredicate(binary.left);
    checkPredicate(binary.right);
  }

  function containsAssertion(node: ts.Node): boolean {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
    if (ts.isCallExpression(node)) {
      const call = importedName(node.expression);
      if (call === 'expect' || call.startsWith('expect.') || /^assert(?:\.|$)/.test(call)) return true;
    }
    return ts.forEachChild(node, (child) => containsAssertion(child) || undefined) === true;
  }

  function diagnosticOnly(statement: ts.Statement): boolean {
    if (ts.isEmptyStatement(statement)) return true;
    if (ts.isReturnStatement(statement)) return !statement.expression;
    if (!ts.isExpressionStatement(statement)) return false;
    const expression = unwrap(statement.expression);
    return ts.isStringLiteralLike(expression) || (ts.isCallExpression(expression)
      && /^(?:console|logger|log)\.(?:log|debug|info|warn|error|trace)$/.test(importedName(expression.expression)));
  }

  function tlsException(property: ts.PropertyAssignment): boolean {
    if (!ts.isObjectLiteralExpression(property.parent)) return false;
    const properties = property.parent.properties;
    if (properties.some((item) => ts.isSpreadAssignment(item)
        || (item.name && ts.isComputedPropertyName(item.name)))) return false;
    const bases = properties.filter((item): item is ts.PropertyAssignment =>
      ts.isPropertyAssignment(item) && text(item.name) === 'baseURL');
    const [base] = bases;
    if (bases.length !== 1 || !base || !ts.isStringLiteralLike(base.initializer)
        || !/^https:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/[^\\\s]*)?$/.test(base.initializer.text)) {
      return false;
    }
    return ts.getLeadingCommentRanges(source, property.getFullStart())?.some(({ pos, end }) =>
      /^\/\/ qa-harness: allow-https-errors loopback - \S[^\r\n]*$/.test(source.slice(pos, end))
      && /^\r?\n[ \t]*$/.test(source.slice(end, property.getStart(file)))) ?? false;
  }

  function isDelayPromise(node: ts.NewExpression): boolean {
    const executor = node.arguments?.[0];
    if (text(node.expression) !== 'Promise' || !executor
        || !(ts.isArrowFunction(executor) || ts.isFunctionExpression(executor))) return false;
    const resolveParameter = executor.parameters[0];
    if (!resolveParameter || !ts.isIdentifier(resolveParameter.name)) return false;
    const resolveName = resolveParameter.name.text;
    return contains(executor.body, (child) => {
      if (!ts.isCallExpression(child) || !/^(?:(?:globalThis|window|timers)\.)?setTimeout$/.test(
        importedName(child.expression),
      )) return false;
      const callback = child.arguments[0];
      if (!callback) return false;
      if (ts.isIdentifier(callback)) return callback.text === resolveName;
      if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return false;
      let action: ts.Node = callback.body;
      if (ts.isBlock(action) && action.statements.length === 1) {
        const [statement] = action.statements;
        if (statement && (ts.isExpressionStatement(statement) || ts.isReturnStatement(statement))
            && statement.expression) action = statement.expression;
      }
      return ts.isCallExpression(action) && text(action.expression) === resolveName;
    });
  }

  function checkCall(node: ts.CallExpression): void {
    const method = text(node.expression);
    const name = importedName(node.expression);
    const [arg, second] = node.arguments;
    const callee = unwrap(node.expression);
    const assertion = ts.isPropertyAccessExpression(callee) ? expectCall(callee.expression) : undefined;
    if (assertion && predicateMatchers.has(method)) {
      const [actual] = assertion.arguments;
      const expected = arg && unwrap(arg);
      if (actual && (method === 'toBeTruthy' || method === 'toBeFalsy'
          || expected?.kind === ts.SyntaxKind.TrueKeyword || expected?.kind === ts.SyntaxKind.FalseKeyword)) {
        checkPredicate(actual);
      }
      if (arg && equalityMatchers.has(method) && booleanExpression(arg)) report(arg.getStart(file), logicalExpectation);
    } else if (arg && /^assert(?:\.(?:default|ok|strict))?$/.test(name)) {
      checkPredicate(arg);
    }
    if (arg && second && /^assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)$/.test(name)) {
      if (booleanExpression(second)) report(second.getStart(file), logicalExpectation);
      if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(unwrap(second).kind)) checkPredicate(arg);
    }
    if (method === 'waitForTimeout' || name === 'timers/promises.setTimeout'
        || ((/^(?:(?:globalThis|window|timers)\.)?setTimeout$/.test(name) || /^(?:sleep|delay)$/.test(name))
            && ts.isAwaitExpression(node.parent))) {
      report(node.getStart(file), wait);
    }
    if (arg && locatorMethods.has(method) && ts.isStringLiteralLike(unwrap(arg)) && absoluteXpath(text(unwrap(arg)))) {
      report(arg.getStart(file), xpath);
    }
    if (arg && /^(?:(?:globalThis|window)\.)?(?:Number|parseFloat)$|^Number\.parseFloat$/.test(name)
        && isMoneyConversion(node)) {
      report(node.getStart(file), money);
    }
    if (arg && method === 'fill' && ts.isPropertyAccessExpression(callee)
        && ts.isCallExpression(callee.expression)
        && /^(?:locator|getByLabel|getByPlaceholder|getByTestId)$/.test(text(callee.expression.expression))
        && callee.expression.arguments.some((item) => isCredential(text(item).replace(/^[#[\]]+|[[\]]+$/g, '')))
        && hasSecretLiteral(arg)) {
      report(arg.getStart(file), credential);
    }
    if (/^child\.(?:exec|execSync)$/.test(name)) report(node.getStart(file), shell);
    if (/^child\.(?:spawn|spawnSync|execFile|execFileSync)$/.test(name)) {
      for (const argument of node.arguments) {
        const options = unwrap(argument);
        if (!ts.isObjectLiteralExpression(options)) continue;
        const shellOption = options.properties.find((property) => ts.isPropertyAssignment(property)
          && text(property.name) === 'shell' && unwrap(property.initializer).kind !== ts.SyntaxKind.FalseKeyword);
        if (shellOption) report(shellOption.getStart(file), shell);
      }
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) checkCall(node);
    if (ts.isNewExpression(node) && isDelayPromise(node)) {
      report(node.getStart(file), wait);
    }
    if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node))
        && node.initializer && embeddedSecret(text(node.name), node.initializer, path)) {
      report(node.getStart(file), credential);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && embeddedSecret(text(node.left), node.right, path)) {
      report(node.getStart(file), credential);
    }
    if (ts.isPropertyAssignment(node) && text(node.name) === 'ignoreHTTPSErrors'
        && unwrap(node.initializer).kind === ts.SyntaxKind.TrueKeyword && !tlsException(node)) {
      report(node.getStart(file), tls);
    }
    if (ts.isTryStatement(node) && node.catchClause?.block.statements.every(diagnosticOnly)
        && containsAssertion(node.tryBlock)) {
      report(node.catchClause.getStart(file), swallow);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return results.sort((a, b) => a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule));
}

const root = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
const ignored = new Set(['.git', '.venv', 'venv', 'node_modules', 'dist', 'reports', '.data',
  '__pycache__', '.pytest_cache', '.ruff_cache', 'playwright-report', 'test-results']);
const suffixes = new Set(['.ts', '.tsx', '.mts', '.cts']);

export function scanTypeScriptTree(target: string): Finding[] {
  const start = resolve(root, target);
  const inside = relative(root, start);
  if (!target || target.split(/[\\/]/).includes('..') || isAbsolute(inside) || inside === '..'
      || inside.startsWith(`..${sep}`)) throw new Error('Invalid source target.');
  let current = root;
  for (const part of inside.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (ignored.has(part.toLowerCase()) || lstatSync(current).isSymbolicLink()
        || relative(current, realpathSync(current))) throw new Error('Invalid source target.');
  }
  const findings: Finding[] = [];
  function walk(path: string): void {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || relative(path, realpathSync(path))) return;
    if (info.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (!ignored.has(name.toLowerCase())) walk(join(path, name));
      }
    } else if (info.isFile() && suffixes.has(extname(path).toLowerCase())) {
      findings.push(...scanTypeScript(readFileSync(path, 'utf8'), relative(root, path).split(sep).join('/')));
    }
  }
  walk(start);
  return findings;
}

if (import.meta.main) {
  try {
    const [, , target] = process.argv;
    if (!target || process.argv.length !== 3) throw new Error('Invalid source target.');
    process.stdout.write(`${JSON.stringify(scanTypeScriptTree(target))}\n`);
  } catch {
    process.stderr.write('Trusted TypeScript scanner failed to read or scan the selected source.\n');
    process.exitCode = 1;
  }
}
